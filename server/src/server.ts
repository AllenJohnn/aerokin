import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { GeneratedCerts, getOrCreateLocalCaAndCert } from './ca.js';
import {
  isLoopbackRequest,
  isLoopbackIp,
  isStrictLoopbackIp,
  verifyLocalControl,
  requireLocalControl,
  normalizeIp,
} from './loopback.js';
import {
  getAllPrivateIPv4s,
  isPrivateIp,
  getNetworkAddresses,
  watchNetworkChanges,
} from './network.js';
import { serverLogger, LogEntry } from './logger.js';
import { getHostPowerStatus } from './power.js';
import {
  createMoveCoalescer,
  createScroller,
  handleClick,
  handleButton,
  handleScroll,
  handleAbsMove,
  handleAbsClick,
  handleAbsButton,
  handleKey,
  handleText,
  setInputBackend,
} from './input.js';
import {
  validateClientMessage,
  ConnectionRateLimiter,
  WS_MAX_PAYLOAD_BYTES,
  WS_CLOSE_POLICY_VIOLATION,
} from './protocol.js';
import { parseAllowedOrigins, isOriginAllowed } from './origin.js';
import { MediaManager } from './media-manager.js';
import { DeviceStore, DevicePublicInfo } from './device-store.js';
import { PairingManager } from './pairing-manager.js';
import { StreamService, MonitorService } from './desktop/index.js';
import { FeatureManager } from './features/FeatureManager.js';
import { SystemStatsService } from './stats/SystemStatsService.js';
import { SignalingClient } from './transport/SignalingClient.js';
import { ClipboardService } from './clipboard/ClipboardService.js';
import { ScreenshotService } from './screenshot/ScreenshotService.js';
import { QuickActionService } from './actions/QuickActionService.js';
import { PowerActionExecutor } from './actions/PowerActionExecutor.js';
import { InputBackend } from './input/InputBackend.js';

export interface ServerConfig {
  port: number;
  lanIp: string;
  token?: string; // Optional legacy token
  legacyToken?: string;
  publicDir: string;
  certsDir: string;
  allowedOrigins?: Set<string>;
  deviceStore?: DeviceStore;
  pairingManager?: PairingManager;
  streamService?: StreamService;
  featureManager?: FeatureManager;
  statsService?: SystemStatsService;
  clipboardService?: ClipboardService;
  screenshotService?: ScreenshotService;
  quickActionService?: QuickActionService;
  powerExecutor?: PowerActionExecutor;
  inputBackend?: InputBackend;
  downloadsDir?: string;
}

export interface ActivityEvent {
  id: string;
  time: number;
  type:
    | 'move'
    | 'click'
    | 'button'
    | 'scroll'
    | 'media'
    | 'ping'
    | 'connect'
    | 'disconnect'
    | 'security'
    | 'system';
  summary: string;
}

/**
 * Returns true if the HTTP request originated from the local machine (loopback).
 */
const isLoopback = isLoopbackRequest;

export function startServer(config: ServerConfig): {
  httpsServer: https.Server;
  wss: WebSocketServer;
  desktopWss: WebSocketServer;
  streamService: StreamService;
  mediaManager: MediaManager;
  deviceStore: DeviceStore;
  pairingManager: PairingManager;
  featureManager: FeatureManager;
  statsService: SystemStatsService;
  clipboardService: ClipboardService;
  screenshotService: ScreenshotService;
  quickActionService: QuickActionService;
  signalingClient: SignalingClient | null;
  hotSwapCertificate: (certs: GeneratedCerts) => void;
  isInputPaused: () => boolean;
  setInputPaused: (paused: boolean) => void;
  revokeDevice: (deviceId: string) => void;
  revokeAll: (exceptDeviceId?: string) => void;
  broadcastDevices: () => void;
} {
  const app = express();
  const allowedOrigins =
    config.allowedOrigins || parseAllowedOrigins(process.env.AEROKIN_ALLOWED_ORIGINS);

  const deviceStore = config.deviceStore || new DeviceStore(config.certsDir);
  const pairingManager = config.pairingManager || new PairingManager();
  const featureManager = config.featureManager || new FeatureManager();
  const statsService = config.statsService || new SystemStatsService();
  const clipboardService = config.clipboardService || new ClipboardService();
  const screenshotService = config.screenshotService || new ScreenshotService();
  if (config.inputBackend) {
    setInputBackend(config.inputBackend);
  }
  const quickActionService =
    config.quickActionService ||
    new QuickActionService(undefined, config.powerExecutor, config.inputBackend);

  // In-memory state for desktop localhost dashboard
  const activeSockets = new Set<WebSocket>();
  const socketsByDeviceId = new Map<string, Set<WebSocket>>();
  const unauthConnectionsByIp = new Map<string, number>();
  const latencyHistoryByDevice = new Map<string, number[]>();
  const phoneBatteryByDevice = new Map<
    string,
    { percent: number | null; charging: boolean | null }
  >();
  const sseClients = new Set<express.Response>();

  let lastLatency: number | null = null;
  const eventBuffer: ActivityEvent[] = [];
  let isInputPaused = false;
  let signalingClient: SignalingClient | null = null;
  const rawHosted = (process.env.AEROKIN_HOSTED_URL || '').trim().replace(/\/+$/, '');

  function setInputPaused(paused: boolean) {
    isInputPaused = paused;
    recordEvent('security', `Remote input ${isInputPaused ? 'PAUSED' : 'RESUMED'} by PC operator`);
    broadcastDashboardEvent('pause_status', { paused: isInputPaused });
    for (const ws of activeSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'input_pause_status', paused: isInputPaused }));
        } catch {}
      }
    }
  }

  function broadcastDashboardEvent(event: string, data: any) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  // Hook action countdown changes to SSE
  quickActionService.onCountdownChange((state) => {
    broadcastDashboardEvent('countdown_update', state);
  });

  // Hook feature flag changes to SSE and active sockets
  featureManager.onFlagsChange((flags) => {
    broadcastDashboardEvent('features_update', flags);
    const flagsPayload = JSON.stringify({ type: 'features_status', flags });
    for (const ws of activeSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(flagsPayload);
        } catch {}
      }
    }
  });

  function recordDeviceLatency(deviceId: string, rtt: number) {
    let hist = latencyHistoryByDevice.get(deviceId);
    if (!hist) {
      hist = [];
      latencyHistoryByDevice.set(deviceId, hist);
    }
    hist.push(rtt);
    if (hist.length > 60) {
      hist.shift();
    }
    lastLatency = rtt;
    broadcastDashboardEvent('latency_sample', {
      deviceId,
      rtt,
      history: hist,
    });
  }

  function getEnrichedDeviceList() {
    const devs = deviceStore.listDevices();
    return devs.map((d) => {
      const devSockets = socketsByDeviceId.get(d.deviceId);
      const isConnected = !!devSockets && devSockets.size > 0;
      let clientIp = '';
      if (isConnected && devSockets) {
        for (const s of devSockets) {
          const rawIp = (s as any)._socket?.remoteAddress || '';
          if (rawIp) {
            clientIp = normalizeIp(rawIp);
            break;
          }
        }
      }
      const history = latencyHistoryByDevice.get(d.deviceId) || [];
      const currentLatency = history.length > 0 ? history[history.length - 1] : null;
      const battery = phoneBatteryByDevice.get(d.deviceId) || null;

      return {
        ...d,
        isConnected,
        clientIp: clientIp || undefined,
        currentLatency,
        latencyHistory: history,
        battery,
      };
    });
  }

  function getFullDashboardStatus() {
    const activeCode = pairingManager.getActiveCode();
    const currentCode = activeCode ? activeCode.code : '';
    const pairUrl = currentCode
      ? `https://${config.lanIp}:${config.port}/#code=${currentCode}`
      : '';
    const mdnsUrl = currentCode ? `https://aerokin.local:${config.port}/#code=${currentCode}` : '';
    const pcId = deviceStore.getPcId();
    const signalingUrl = (process.env.AEROKIN_SIGNALING_URL || '').trim();
    const hostedBase = rawHosted ? rawHosted.trim().replace(/\/+$/, '') : '';
    const signalHost = signalingUrl
      ? signalingUrl.replace(/^wss?:\/\//i, '').replace(/^https?:\/\//i, '')
      : '';
    const remotePairPayload =
      hostedBase && currentCode
        ? `${hostedBase}/#agent=${pcId}${signalHost ? `&signal=${encodeURIComponent(signalHost)}` : ''}&code=${currentCode}`
        : undefined;

    const networkAddrs = getNetworkAddresses(config.port);
    const primaryPhoneUrl = networkAddrs.primaryPhoneUrl;
    const ipFallbackUrls = networkAddrs.ipUrls;

    return {
      devices: getEnrichedDeviceList(),
      trustedMode: deviceStore.isTrustedNetworkMode(),
      addresses: networkAddrs,
      pairing: {
        code: currentCode,
        expiresInSeconds: activeCode ? activeCode.validForSeconds : 0,
        url: pairUrl,
        mdnsUrl,
        primaryPhoneUrl,
        ipFallbackUrls,
        remotePairPayload: remotePairPayload || undefined,
        pcId,
        signalingUrl: signalingUrl || undefined,
        pendingApproval: pairingManager.getPendingApproval(),
      },
      desktop: streamService.getSessionInfo(),
      media: mediaManager.getCurrentStatus(),
      isPaused: isInputPaused,
      webrtc: {
        pcId,
        signalingUrl: signalingUrl || null,
        signalingConnected: signalingClient ? signalingClient.isConnected() : false,
        turnConfigured: !!(process.env.AEROKIN_COTURN_HOST || process.env.AEROKIN_SIGNALING_URL),
        remotePairPayload: remotePairPayload || null,
      },
      pc: {
        hostname: os.hostname(),
        lanIp: config.lanIp,
        port: config.port,
        uptime: Math.round(os.uptime()),
        power: getHostPowerStatus(),
      },
      recentEvents: eventBuffer.slice(-25),
      systemStats: statsService.collectSynchronousMetrics(),
      actions: {
        recent: quickActionService.getRecentActions(),
        countdown: quickActionService.getCountdownState(),
      },
      features: featureManager.getFlags(),
      clipboardSharedCount: clipboardService.getHistory().length,
    };
  }

  // 2s server-side ping to measure exact RTT per connected device
  const serverPingInterval = setInterval(() => {
    const now = Date.now();
    for (const [deviceId, sockets] of socketsByDeviceId.entries()) {
      for (const ws of sockets) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'server_ping', t: now }));
          } catch {}
        }
      }
    }
  }, 2000);

  // Hook serverLogger entries to real-time dashboard event stream
  const onLogEntry = (entry: LogEntry) => {
    broadcastDashboardEvent('log_entry', entry);
  };
  serverLogger.on('entry', onLogEntry);

  // Hook pairing approvals to dashboard event stream
  pairingManager.on('approval_requested', (req) => {
    broadcastDashboardEvent('pairing_request', req);
  });

  pairingManager.on('approval_resolved', (ev) => {
    broadcastDashboardEvent('approval_resolved', ev);
  });

  // Hook feature flags and action countdowns to dashboard event stream
  featureManager.onFlagsChange((flags) => {
    broadcastDashboardEvent('features_update', flags);
  });

  quickActionService.onCountdownChange((state) => {
    broadcastDashboardEvent('countdown_update', state);
  });

  function recordEvent(type: ActivityEvent['type'], summary: string) {
    const event: ActivityEvent = {
      id: `${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      time: Date.now(),
      type,
      summary,
    };
    eventBuffer.push(event);
    if (eventBuffer.length > 50) {
      eventBuffer.shift();
    }
  }

  // Initialize StreamService for live desktop remote
  const streamService = config.streamService || new StreamService({ deviceStore });

  function broadcastDesktopStatus() {
    const payload = JSON.stringify({
      type: 'desktop_status',
      state: streamService.getState(),
      backend: streamService.getActiveBackend(),
      monitor: streamService.getActiveMonitor(),
      stats: streamService.getStats(),
    });
    for (const ws of activeSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  function broadcastDesktopStats(stats: any) {
    const payload = JSON.stringify({
      type: 'desktop_stats',
      stats,
    });
    for (const ws of activeSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  streamService.setOnStatusChange((state, error) => {
    broadcastDesktopStatus();
    broadcastDashboardEvent('desktop_status', streamService.getSessionInfo());
    if (error) {
      recordEvent('disconnect', `Desktop stream error: ${error}`);
    }
  });

  streamService.setOnBackendChange(() => {
    broadcastDesktopStatus();
    broadcastDashboardEvent('desktop_status', streamService.getSessionInfo());
  });

  streamService.setOnStatsUpdate((stats) => {
    broadcastDesktopStats(stats);
    broadcastDashboardEvent('desktop_stats', stats);
  });

  function closeDeviceSockets(deviceId: string) {
    if (streamService.getSessionInfo().deviceId === deviceId) {
      streamService.stopSession('Device revoked');
    }
    const set = socketsByDeviceId.get(deviceId);
    if (set) {
      for (const socket of set) {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close(4001, 'Device revoked');
        }
      }
      socketsByDeviceId.delete(deviceId);
    }
  }

  function broadcastDevices() {
    const payload = JSON.stringify({
      type: 'devices',
      list: deviceStore.listDevices(),
    });
    for (const ws of activeSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
    broadcastDashboardEvent('devices_update', getEnrichedDeviceList());
  }

  function revokeDevice(deviceId: string) {
    const tokenHash = deviceStore.getSignalingTokenHashForDevice(deviceId);
    deviceStore.revokeDevice(deviceId);
    if (tokenHash && signalingClient) {
      signalingClient.removeClientToken(tokenHash);
    }
    closeDeviceSockets(deviceId);
    latencyHistoryByDevice.delete(deviceId);
    phoneBatteryByDevice.delete(deviceId);
    broadcastDevices();
  }

  function revokeAll(exceptDeviceId?: string) {
    const revoked = deviceStore.revokeAllDevices(exceptDeviceId);
    for (const id of revoked) {
      const tokenHash = deviceStore.getSignalingTokenHashForDevice(id);
      if (tokenHash && signalingClient) {
        signalingClient.removeClientToken(tokenHash);
      }
      closeDeviceSockets(id);
      latencyHistoryByDevice.delete(id);
      phoneBatteryByDevice.delete(id);
    }
    broadcastDevices();
  }

  // Initialize MediaManager (Tier 1: Keys, Tier 2: SMTC, Tier 3: Profiles)
  const mediaManager = new MediaManager();

  // Broadcast state changes to all authorized clients
  mediaManager.setOnStateChange((nowPlaying, sessions, volume, muted) => {
    const payloadNowPlaying = JSON.stringify({
      type: 'nowplaying',
      ...nowPlaying,
      volume,
      muted,
    });
    const payloadSessions = JSON.stringify({
      type: 'sessions',
      list: sessions,
    });

    for (const ws of activeSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payloadNowPlaying);
        ws.send(payloadSessions);
      }
    }
    broadcastDashboardEvent('media_status', mediaManager.getCurrentStatus());
  });

  // Body parsing for JSON
  app.use(express.json({ limit: '16kb' }));

  // Serve static PWA files from public folder
  app.use(
    express.static(config.publicDir, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html') || filePath.endsWith('manifest.json')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else if (
          filePath.includes(path.sep + 'assets' + path.sep) ||
          filePath.includes('/assets/')
        ) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    })
  );

  // Health check endpoint (accessible to all; CORS enabled ONLY for allow-listed origins)
  app.options('/health', (req, res) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, config.lanIp, config.port, allowedOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.sendStatus(204);
    } else {
      res.sendStatus(403);
    }
  });

  app.get('/health', (req, res) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, config.lanIp, config.port, allowedOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    }
    res.json({
      status: 'ok',
      service: 'aerokin-server',
      pcId: deviceStore.getPcId(),
      pcName: deviceStore.getPcIdentity().name,
      addresses: getNetworkAddresses(config.port),
      trustedMode: deviceStore.isTrustedNetworkMode(),
    });
  });

  // REST API: Pairing CORS preflight
  app.options('/api/pair', (req, res) => {
    const origin = req.headers.origin;
    if (isOriginAllowed(origin, config.lanIp, config.port, allowedOrigins)) {
      if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-AeroKin-Local');
      res.sendStatus(204);
    } else {
      res.sendStatus(403);
    }
  });

  // REST API: Pairing submission (Phone submits 8-digit code OR auto-registers in trusted mode)
  app.post('/api/pair', async (req, res) => {
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, config.lanIp, config.port, allowedOrigins)) {
      res.status(403).json({ error: 'Forbidden: Disallowed Origin' });
      return;
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }

    const clientIp = req.socket.remoteAddress || 'unknown';
    const clientIpNormalized = normalizeIp(clientIp);
    const code = req.body?.code;
    const name = req.body?.name;
    const platform = req.body?.platform;
    const clientDeviceId = req.body?.deviceId || req.body?.clientDeviceId;
    const clientCredential = req.body?.credential || req.body?.clientCredential;

    const deviceName =
      typeof name === 'string' && name.trim() ? name.trim().slice(0, 64) : 'iPhone';
    const devicePlatform =
      typeof platform === 'string' && platform.trim() ? platform.trim().slice(0, 32) : 'Browser';

    // 1. Trusted-Network Mode Auto-Registration (no code required from private IP)
    if (req.body?.autoRegister || !code) {
      if (!isPrivateIp(clientIpNormalized)) {
        res.status(403).json({
          error: 'Forbidden: Auto-registration is only permitted from private networks',
        });
        return;
      }

      if (!deviceStore.isTrustedNetworkMode()) {
        res.status(403).json({
          error: 'Forbidden: Trusted network mode is disabled. 8-digit code required.',
        });
        return;
      }

      const devId =
        typeof clientDeviceId === 'string' && clientDeviceId.trim()
          ? clientDeviceId.trim()
          : `dev_${crypto.randomBytes(8).toString('hex')}`;
      const cred =
        typeof clientCredential === 'string' && clientCredential.trim()
          ? clientCredential.trim()
          : crypto.randomBytes(32).toString('base64url');

      const isRemote = req.body?.remote === true || req.body?.pairedVia === 'remote';
      const { record } = deviceStore.registerOrReplaceDevice(
        devId,
        cred,
        deviceName,
        devicePlatform,
        {
          pairedVia: isRemote ? 'remote' : 'lan',
          remote: isRemote,
        }
      );

      if (record.signalingTokenHash && signalingClient) {
        signalingClient.addClientToken(record.signalingTokenHash);
      }
      broadcastDevices();

      res.json({
        ok: true,
        deviceId: record.deviceId,
        credential: cred,
        name: record.name,
        pcId: deviceStore.getPcId(),
        pcName: deviceStore.getPcIdentity().name,
      });
      return;
    }

    // 2. Code-based pairing flow (when trusted mode is off, or user explicitly pairs with code)
    if (typeof code !== 'string' || !code.trim()) {
      res.status(400).json({ error: 'Pairing code is required' });
      return;
    }

    const result = await pairingManager.submitPairing(code, deviceName, devicePlatform, clientIp);
    if (!result.ok) {
      res.status(result.lockedOut ? 429 : 403).json({
        error: result.error || 'Pairing failed',
        lockedOut: result.lockedOut,
        remainingSeconds: result.remainingSeconds,
      });
      return;
    }

    const devId =
      typeof clientDeviceId === 'string' && clientDeviceId.trim()
        ? clientDeviceId.trim()
        : `dev_${crypto.randomBytes(8).toString('hex')}`;
    const cred =
      typeof clientCredential === 'string' && clientCredential.trim()
        ? clientCredential.trim()
        : crypto.randomBytes(32).toString('base64url');

    const isRemote = req.body?.remote === true || req.body?.pairedVia === 'remote';
    const { record } = deviceStore.registerOrReplaceDevice(
      devId,
      cred,
      deviceName,
      devicePlatform,
      {
        pairedVia: isRemote ? 'remote' : 'lan',
        remote: isRemote,
      }
    );

    if (record.signalingTokenHash && signalingClient) {
      signalingClient.addClientToken(record.signalingTokenHash);
    }
    broadcastDevices();

    res.json({
      ok: true,
      deviceId: record.deviceId,
      credential: cred,
      name: record.name,
      pcId: deviceStore.getPcId(),
      pcName: deviceStore.getPcIdentity().name,
    });
  });

  // REST API: Pairing info (Active Code & URLs) - LOOPBACK ONLY (403 for LAN, NO CORS)
  app.get('/api/pair', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }

    const activeCode = pairingManager.getActiveCode();
    const currentCode = activeCode ? activeCode.code : '';
    const pairUrl = currentCode
      ? `https://${config.lanIp}:${config.port}/#code=${currentCode}`
      : '';
    const mdnsUrl = currentCode ? `https://aerokin.local:${config.port}/#code=${currentCode}` : '';

    const hostedPairUrl =
      rawHosted && currentCode
        ? `${rawHosted}/#host=${config.lanIp}:${config.port}&code=${currentCode}`
        : undefined;

    const pcId = deviceStore.getPcId();
    const signalingUrl = (process.env.AEROKIN_SIGNALING_URL || '').trim();
    const hostedBase = rawHosted ? rawHosted.trim().replace(/\/+$/, '') : '';
    const signalHost = signalingUrl
      ? signalingUrl.replace(/^wss?:\/\//i, '').replace(/^https?:\/\//i, '')
      : '';
    const remotePairPayload =
      hostedBase && currentCode
        ? `${hostedBase}/#agent=${pcId}${signalHost ? `&signal=${encodeURIComponent(signalHost)}` : ''}&code=${currentCode}`
        : undefined;

    res.json({
      url: pairUrl,
      mdnsUrl,
      remotePairPayload: remotePairPayload || undefined,
      pcId,
      signalingUrl: signalingUrl || undefined,
      hostedUrl: rawHosted || undefined,
      hostedPairUrl,
      code: currentCode,
      expiresInSeconds: activeCode ? activeCode.validForSeconds : 0,
      lanIp: config.lanIp,
      port: config.port,
    });
  });

  // REST API: Live Server Status & Recent Events - LOOPBACK ONLY (403 for LAN)
  app.get('/api/status', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }

    res.json({
      activeClients: activeSockets.size,
      connectedClients: activeSockets.size,
      lastLatency,
      recentEvents: eventBuffer.slice(-25),
      mediaStatus: mediaManager.getCurrentStatus(),
      devices: deviceStore.listDevices(),
    });
  });

  // Dedicated PC Dashboard Route (Loopback only, serves index.html)
  app.get('/dashboard', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).send('Forbidden: /dashboard is restricted to the local PC.');
      return;
    }
    res.sendFile(path.join(config.publicDir, 'index.html'));
  });

  // REST API: Full Dashboard Status Snapshot - LOOPBACK ONLY (403 for LAN)
  app.get('/api/dashboard/status', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }
    res.json(getFullDashboardStatus());
  });

  // REST API: Real-time Dashboard Server-Sent Events (SSE) Stream - LOOPBACK ONLY (403 for LAN)
  app.get('/api/dashboard/events', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.flushHeaders?.();

    // Send initial snapshot as 'init' event
    res.write(`event: init\ndata: ${JSON.stringify(getFullDashboardStatus())}\n\n`);

    sseClients.add(res);

    // Keepalive comment ping every 15s to keep connection open through proxies
    const keepAlive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 15_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // REST API: Dashboard Pairing Approval - LOOPBACK ONLY & HARDENED
  app.post('/api/pair/approve', requireLocalControl, (req, res) => {
    const { requestId, approved } = req.body || {};
    if (typeof requestId !== 'string') {
      res.status(400).json({ error: 'requestId is required' });
      return;
    }

    const ok = pairingManager.respondApproval(requestId, Boolean(approved), 'dashboard');
    res.json({ ok });
  });

  // REST API: Regenerate 8-digit Pairing Code - LOOPBACK ONLY & HARDENED
  app.post('/api/pair/regenerate', requireLocalControl, (req, res) => {
    const newCode = pairingManager.generateCode();
    broadcastDashboardEvent('pairing_update', {
      code: newCode.code,
      expiresInSeconds: newCode.validForSeconds,
    });

    res.json({
      ok: true,
      code: newCode.code,
      expiresInSeconds: newCode.validForSeconds,
    });
  });

  // REST API: Rename Device - LOOPBACK ONLY & HARDENED
  app.post('/api/devices/rename', requireLocalControl, (req, res) => {
    const { deviceId, name } = req.body || {};
    if (typeof deviceId !== 'string' || typeof name !== 'string') {
      res.status(400).json({ error: 'deviceId and name are required' });
      return;
    }

    deviceStore.renameDevice(deviceId, name.trim().slice(0, 64));
    broadcastDevices();
    res.json({ ok: true });
  });

  // REST API: Disconnect Live Device Sockets - LOOPBACK ONLY & HARDENED
  app.post('/api/devices/disconnect', requireLocalControl, (req, res) => {
    const { deviceId } = req.body || {};
    if (typeof deviceId !== 'string') {
      res.status(400).json({ error: 'deviceId is required' });
      return;
    }

    closeDeviceSockets(deviceId);
    broadcastDevices();
    res.json({ ok: true });
  });

  // REST API: Revoke Device - LOOPBACK ONLY & HARDENED
  app.post('/api/devices/revoke', requireLocalControl, (req, res) => {
    const { deviceId } = req.body || {};
    if (typeof deviceId !== 'string') {
      res.status(400).json({ error: 'deviceId is required' });
      return;
    }

    revokeDevice(deviceId);
    res.json({ ok: true });
  });

  // REST API: Revoke All Devices - LOOPBACK ONLY & HARDENED
  app.post('/api/devices/revoke-all', requireLocalControl, (req, res) => {
    revokeAll();
    res.json({ ok: true });
  });

  // REST API: Get Remote Input Pause Status - LOOPBACK ONLY
  app.get(['/api/dashboard/pause', '/pause'], (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }

    res.json({ paused: isInputPaused });
  });

  // REST API: Toggle Remote Input Pause Status - LOOPBACK ONLY & HARDENED
  app.post(['/api/dashboard/pause', '/pause'], requireLocalControl, (req, res) => {
    const { paused } = req.body || {};
    setInputPaused(Boolean(paused));
    res.json({ ok: true, paused: isInputPaused });
  });

  // REST API: Graceful Server Exit - LOOPBACK ONLY & HARDENED
  app.post(['/api/dashboard/quit', '/quit'], requireLocalControl, (req, res) => {
    res.json({ ok: true, shuttingDown: true });
    setTimeout(() => {
      process.exit(0);
    }, 200);
  });

  // REST API: Server Restart Signal - LOOPBACK ONLY & HARDENED
  app.post(['/api/dashboard/restart', '/restart'], requireLocalControl, (req, res) => {
    res.json({ ok: true, restarting: true });
    setTimeout(() => {
      process.exit(42);
    }, 200);
  });

  // REST API: Get Trusted-Network Mode - LOOPBACK ONLY
  app.get('/api/dashboard/trusted-mode', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }
    res.json({ trustedMode: deviceStore.isTrustedNetworkMode() });
  });

  // REST API: Toggle Trusted-Network Mode - LOOPBACK ONLY & HARDENED
  app.post('/api/dashboard/trusted-mode', requireLocalControl, (req, res) => {
    const { trustedMode } = req.body || {};
    deviceStore.setTrustedNetworkMode(Boolean(trustedMode));
    broadcastDashboardEvent('trusted_mode_update', {
      trustedMode: deviceStore.isTrustedNetworkMode(),
    });
    res.json({ ok: true, trustedMode: deviceStore.isTrustedNetworkMode() });
  });

  // REST API: Secure File Transfer / Drop to PC (Downloads/AeroKin/)
  app.post(
    '/api/transfer/upload',
    express.raw({ type: '*/*', limit: '50mb' }),
    async (req, res) => {
      // 1. Authenticate: Loopback OR verified device credentials
      const deviceId = (req.headers['x-aerokin-device-id'] as string) || '';
      const credential = (req.headers['x-aerokin-credential'] as string) || '';
      const isAuthed =
        isLoopback(req) ||
        (deviceId && credential && deviceStore.verifyCredential(deviceId, credential));

      if (!isAuthed) {
        res.status(401).json({ error: 'Unauthorized: Valid device credentials required' });
        return;
      }

      // 1.5 Enforce file upload feature flag (disabled by default in server settings)
      if (!featureManager.isEnabled('fileUpload')) {
        res
          .status(403)
          .json({ error: 'File transfer upload is disabled in server settings by PC operator.' });
        return;
      }

      // 2. Extract & sanitize filename
      const rawHeaderName = (req.headers['x-aerokin-filename'] as string) || '';
      let filename = 'file_' + Date.now();
      if (rawHeaderName) {
        try {
          filename = decodeURIComponent(rawHeaderName);
        } catch {
          filename = rawHeaderName;
        }
      }

      const safeFilename = path.basename(filename).replace(/[/\\?%*:|"<>]/g, '_');
      if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
        res.status(400).json({ error: 'Invalid filename' });
        return;
      }

      // 3. Ensure target directory exists: config.downloadsDir or ~/Downloads/AeroKin/
      const targetDir = config.downloadsDir || path.join(os.homedir(), 'Downloads', 'AeroKin');
      try {
        fs.mkdirSync(targetDir, { recursive: true });
      } catch (err: any) {
        res.status(500).json({ error: 'Failed to create destination folder: ' + err?.message });
        return;
      }

      // 4. Unique filename if collision
      let finalPath = path.join(targetDir, safeFilename);
      if (fs.existsSync(finalPath)) {
        const ext = path.extname(safeFilename);
        const base = path.basename(safeFilename, ext);
        finalPath = path.join(targetDir, `${base}_${Date.now()}${ext}`);
      }

      // 5. Write file
      const fileBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (fileBuffer.length === 0) {
        res.status(400).json({ error: 'Empty file payload' });
        return;
      }

      try {
        fs.writeFileSync(finalPath, fileBuffer);
        const senderName = deviceId
          ? deviceStore.getDevice(deviceId)?.name || deviceId
          : 'Local Operator';
        recordEvent(
          'system',
          `File received from ${senderName}: ${path.basename(finalPath)} (${fileBuffer.length} bytes)`
        );
        res.json({
          ok: true,
          filename: path.basename(finalPath),
          path: finalPath,
          bytes: fileBuffer.length,
        });
      } catch (err: any) {
        res.status(500).json({ error: 'Failed to write file: ' + err?.message });
      }
    }
  );

  // REST API: Stop Desktop Remote Stream - LOOPBACK ONLY & HARDENED
  app.post('/api/desktop/stop', requireLocalControl, async (req, res) => {
    await streamService.stopSession('Terminated from PC Dashboard');
    res.json({ ok: true });
  });

  // REST API: Cancel Action Countdown - LOOPBACK ONLY & HARDENED
  app.post('/api/dashboard/actions/cancel', requireLocalControl, (req, res) => {
    const result = quickActionService.cancelCountdown();
    res.json(result);
  });

  // REST API: Get/Update Feature Flags - LOOPBACK ONLY (403 for LAN)
  app.get('/api/dashboard/features', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }
    res.json(featureManager.getFlags());
  });

  app.post('/api/dashboard/features', requireLocalControl, (req, res) => {
    const updated = featureManager.updateFlags(req.body || {});
    res.json({ ok: true, flags: updated });
  });

  // REST API: Live System Stats - LOOPBACK ONLY (403 for LAN)
  app.get('/api/dashboard/stats', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }
    res.json(statsService.collectSynchronousMetrics());
  });

  // REST API: Quick Actions & Launcher Info - LOOPBACK ONLY (403 for LAN)
  app.get('/api/dashboard/actions', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }
    res.json({
      recent: quickActionService.getRecentActions(),
      countdown: quickActionService.getCountdownState(),
      launcherEntries: quickActionService.getLauncherEntries(),
    });
  });

  // REST API: Fetch In-Memory Log Entries - LOOPBACK ONLY (403 for LAN)
  app.get('/api/logs', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }

    const since = Number(req.query.since) || 0;
    const limit = Math.min(1000, Number(req.query.limit) || 200);
    res.json({ entries: serverLogger.getEntries(since, limit) });
  });

  // REST API: Download Redacted Log File (.txt) - LOOPBACK ONLY (403 for LAN)
  app.get('/api/logs/download', (req, res) => {
    if (!isLoopback(req)) {
      res.status(403).json({ error: 'Forbidden: Loopback only' });
      return;
    }

    const entries = serverLogger.getEntries(0, 1000);
    const lines = entries.map(
      (e) =>
        `[${new Date(e.timestamp).toISOString()}] [${e.level.toUpperCase()}] [${e.category.toUpperCase()}] ${e.message}`
    );
    const text = lines.join('\r\n');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="aerokin-logs-${Date.now()}.txt"`);
    res.send(text);
  });

  // Get or create Local Root CA & 365-day Leaf Cert with comprehensive SANs
  let certs = getOrCreateLocalCaAndCert(config.certsDir, config.lanIp);

  const httpsServer = https.createServer(
    {
      key: certs.serverKeyPem,
      cert: certs.serverCertPem,
    },
    app
  );

  function hotSwapCertificate(newCerts: GeneratedCerts): void {
    certs = newCerts;
    if (typeof httpsServer.setSecureContext === 'function') {
      httpsServer.setSecureContext({
        key: newCerts.serverKeyPem,
        cert: newCerts.serverCertPem,
      });
      console.log('[Security] TLS secure context hot-swapped into running server without restart.');
    }
  }

  // Watch network interface changes and hot-swap certificate with updated SANs
  const networkWatcher = watchNetworkChanges(() => {
    try {
      console.log(
        '[Network] Network change detected. Regenerating leaf certificate and hot-swapping TLS context...'
      );
      const updatedCerts = getOrCreateLocalCaAndCert(config.certsDir, undefined, undefined, true);
      hotSwapCertificate(updatedCerts);
    } catch (err: any) {
      console.warn(
        '[Network] Failed to hot-swap certificate on network change:',
        err?.message || err
      );
    }
  });

  httpsServer.on('close', () => {
    networkWatcher.stop();
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  const desktopWss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });

  desktopWss.on('connection', (ws: WebSocket, req) => {
    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
    const clientIp = req.socket.remoteAddress || 'unknown';
    let isStreamAuth = false;
    let streamDeviceId: string | null = null;

    // 1. Check query parameters ?deviceId=...&credential=...
    try {
      const parsedUrl = new URL(req.url || '', `https://${req.headers.host || config.lanIp}`);
      const dId = parsedUrl.searchParams.get('deviceId');
      const cred = parsedUrl.searchParams.get('credential');
      if (dId && cred && deviceStore.verifyCredential(dId, cred)) {
        isStreamAuth = true;
        streamDeviceId = dId;
        streamService.handleStreamSocket(ws, dId, clientIp);
      }
    } catch {}

    // 2. 5s auth timeout if not authenticated via query params
    let authTimeout: NodeJS.Timeout | null = null;
    if (!isStreamAuth) {
      authTimeout = setTimeout(() => {
        if (!isStreamAuth) {
          try {
            ws.close(4001, 'Stream auth timeout (5s)');
          } catch {}
        }
      }, 5000);

      ws.on('message', (data: Buffer | string) => {
        if (isStreamAuth) return;
        try {
          const raw = typeof data === 'string' ? data : data.toString('utf8');
          const parsed = JSON.parse(raw);
          if (
            parsed &&
            parsed.type === 'auth' &&
            typeof parsed.deviceId === 'string' &&
            typeof parsed.credential === 'string'
          ) {
            if (deviceStore.verifyCredential(parsed.deviceId, parsed.credential)) {
              isStreamAuth = true;
              streamDeviceId = parsed.deviceId;
              if (authTimeout) {
                clearTimeout(authTimeout);
                authTimeout = null;
              }
              ws.send(JSON.stringify({ type: 'stream_auth_ok', deviceId: parsed.deviceId }));
              streamService.handleStreamSocket(ws, parsed.deviceId, clientIp);
              return;
            }
          }
        } catch {}

        if (authTimeout) {
          clearTimeout(authTimeout);
          authTimeout = null;
        }
        try {
          ws.close(4001, 'Unauthorized stream socket');
        } catch {}
      });
    }

    ws.on('close', () => {
      if (authTimeout) {
        clearTimeout(authTimeout);
        authTimeout = null;
      }
    });
  });

  httpsServer.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, config.lanIp, config.port, allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    try {
      const parsedUrl = new URL(req.url || '/', `https://${req.headers.host || config.lanIp}`);
      if (parsedUrl.pathname === '/desktop/stream') {
        desktopWss.handleUpgrade(req, socket, head, (ws) => {
          desktopWss.emit('connection', ws, req);
        });
      } else {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (ws: WebSocket, req) => {
    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
    const clientIp = req.socket.remoteAddress || 'unknown';

    // 1. Concurrency limit: max 4 concurrent unauthenticated connections per IP
    const currentUnauth = unauthConnectionsByIp.get(clientIp) || 0;
    if (currentUnauth >= 4) {
      ws.close(WS_CLOSE_POLICY_VIOLATION, 'Too many unauthenticated connections from IP');
      return;
    }
    unauthConnectionsByIp.set(clientIp, currentUnauth + 1);

    let isAuthenticated = false;
    let authenticatedDeviceId: string | null = null;
    let coalescer: ReturnType<typeof createMoveCoalescer> | null = null;
    let scroller: ReturnType<typeof createScroller> | null = null;
    const rateLimiter = new ConnectionRateLimiter();
    let lastMoveLogTime = 0;
    let invalidMessageCount = 0;

    // Strict 5s authentication timeout
    let authTimeout: NodeJS.Timeout | null = setTimeout(() => {
      if (!isAuthenticated) {
        cleanup();
        ws.close(4001, 'Authentication timed out (5s)');
      }
    }, 5000);

    const cleanup = () => {
      if (authTimeout) {
        clearTimeout(authTimeout);
        authTimeout = null;
      }
      if (!isAuthenticated) {
        const remaining = Math.max(0, (unauthConnectionsByIp.get(clientIp) || 1) - 1);
        if (remaining === 0) {
          unauthConnectionsByIp.delete(clientIp);
        } else {
          unauthConnectionsByIp.set(clientIp, remaining);
        }
      }
      activeSockets.delete(ws);
      if (authenticatedDeviceId) {
        const set = socketsByDeviceId.get(authenticatedDeviceId);
        if (set) {
          set.delete(ws);
          if (set.size === 0) {
            socketsByDeviceId.delete(authenticatedDeviceId);
          }
        }
      }
      if (coalescer) {
        coalescer.destroy();
        coalescer = null;
      }
      if (scroller) {
        scroller.destroy();
        scroller = null;
      }
      statsService.unsubscribe(`${clientIp}_${authenticatedDeviceId || 'client'}`);
      recordEvent('disconnect', 'Client disconnected');
    };

    // Optional legacy query-token check if enabled
    try {
      const parsedUrl = new URL(req.url || '', `https://${req.headers.host || config.lanIp}`);
      const queryToken = parsedUrl.searchParams.get('token');
      const legacySecret = config.legacyToken || config.token;

      if (process.env.AEROKIN_LEGACY_TOKEN === '1' && queryToken && legacySecret) {
        if (queryToken === legacySecret) {
          console.warn(
            '[SECURITY WARNING] Insecure query-token connection accepted (AEROKIN_LEGACY_TOKEN=1).'
          );
          completeAuthentication('legacy_query_device', 'Legacy Device');
        }
      }
    } catch {}

    function completeAuthentication(deviceId: string, deviceName: string) {
      isAuthenticated = true;
      authenticatedDeviceId = deviceId;
      if (authTimeout) {
        clearTimeout(authTimeout);
        authTimeout = null;
      }
      const remaining = Math.max(0, (unauthConnectionsByIp.get(clientIp) || 1) - 1);
      if (remaining === 0) {
        unauthConnectionsByIp.delete(clientIp);
      } else {
        unauthConnectionsByIp.set(clientIp, remaining);
      }

      let devSockets = socketsByDeviceId.get(deviceId);
      if (!devSockets) {
        devSockets = new Set();
        socketsByDeviceId.set(deviceId, devSockets);
      }
      devSockets.add(ws);

      activeSockets.add(ws);
      recordEvent('connect', `Authorized device connected: ${deviceName}`);

      // Initialize per-connection move coalescer and scroller
      coalescer = createMoveCoalescer(8);
      scroller = createScroller();

      // Handshake greeting
      ws.send(
        JSON.stringify({
          type: 'auth_ok',
          deviceId,
          pcId: deviceStore.getPcId(),
          pcName: deviceStore.getPcIdentity().name,
        })
      );
      ws.send(
        JSON.stringify({
          type: 'hello',
          ok: true,
          pcId: deviceStore.getPcId(),
          pcName: deviceStore.getPcIdentity().name,
          addresses: getNetworkAddresses(config.port),
          trustedMode: deviceStore.isTrustedNetworkMode(),
        })
      );
      ws.send(JSON.stringify({ type: 'input_pause_status', paused: isInputPaused }));

      // Send initial media status and sessions list
      const initialStatus = mediaManager.getCurrentStatus();
      ws.send(JSON.stringify({ type: 'sessions', list: initialStatus.sessions }));
      ws.send(
        JSON.stringify({
          type: 'nowplaying',
          ...initialStatus.nowPlaying,
          volume: initialStatus.volume,
          muted: initialStatus.muted,
        })
      );

      // Send current device list
      ws.send(JSON.stringify({ type: 'devices', list: deviceStore.listDevices() }));

      // Send initial feature flags
      ws.send(JSON.stringify({ type: 'features_status', flags: featureManager.getFlags() }));

      // Send initial desktop status and monitors
      ws.send(
        JSON.stringify({ type: 'desktop_monitors', monitors: MonitorService.listMonitors() })
      );
      ws.send(
        JSON.stringify({
          type: 'desktop_status',
          state: streamService.getState(),
          backend: streamService.getActiveBackend(),
          monitor: streamService.getActiveMonitor(),
          stats: streamService.getStats(),
        })
      );
    }

    ws.on('message', async (data: Buffer | string) => {
      try {
        // High-frequency binary datagrams (after authentication)
        if (Buffer.isBuffer(data) && data.length > 0 && isAuthenticated) {
          const opcode = data[0];
          // 0x01: MOVE [opcode(1), dx(int16LE), dy(int16LE)] (5 bytes)
          if (opcode === 0x01 && data.length >= 5) {
            const dx = data.readInt16LE(1);
            const dy = data.readInt16LE(3);
            coalescer?.addMove(dx, dy);
            return;
          }
          // 0x02: SCROLL [opcode(1), dy(int16LE), dx(int16LE)] (5 bytes)
          if (opcode === 0x02 && data.length >= 5) {
            const sDy = data.readInt16LE(1);
            const sDx = data.readInt16LE(3);
            await scroller?.scroll(sDy, sDx);
            return;
          }
          // 0x03: CLICK [opcode(1), button(uint8)] (2 bytes)
          if (opcode === 0x03 && data.length >= 2) {
            const btnCode = data[1];
            const btn = btnCode === 1 ? 'right' : btnCode === 2 ? 'middle' : 'left';
            await handleClick(btn);
            recordEvent('click', `button: ${btn}`);
            return;
          }
          // 0x04: BUTTON [opcode(1), button(uint8), state(uint8)] (3 bytes)
          if (opcode === 0x04 && data.length >= 3) {
            const btnCode = data[1];
            const state = data[2] === 1 ? 'down' : 'up';
            const btn = btnCode === 1 ? 'right' : btnCode === 2 ? 'middle' : 'left';
            await handleButton(btn, state);
            recordEvent('button', `${btn} ${state}`);
            return;
          }
        }

        const raw = typeof data === 'string' ? data : data.toString('utf8');

        // Tiny maxPayload until auth (512 bytes)
        if (!isAuthenticated && raw.length > 512) {
          cleanup();
          ws.close(WS_CLOSE_POLICY_VIOLATION, 'Handshake frame too large');
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          invalidMessageCount++;
          if (invalidMessageCount > 50) {
            ws.close(WS_CLOSE_POLICY_VIOLATION, 'Too many malformed messages');
          }
          return;
        }

        const msg = validateClientMessage(parsed);
        if (!msg) {
          invalidMessageCount++;
          if (invalidMessageCount > 50) {
            ws.close(WS_CLOSE_POLICY_VIOLATION, 'Too many invalid messages');
          }
          return;
        }

        // Before authentication, ONLY 'auth' messages are processed. Drop all input!
        if (!isAuthenticated) {
          if (msg.type !== 'auth') {
            return;
          }

          const valid = deviceStore.verifyCredential(msg.deviceId, msg.credential);
          if (valid) {
            const dev = deviceStore.getDevice(msg.deviceId);
            completeAuthentication(msg.deviceId, dev?.name || 'Device');
            return;
          }

          // In Trusted-Network mode: auto-register device if connecting from private IP
          const clientIpNorm = normalizeIp(clientIp);
          if (deviceStore.isTrustedNetworkMode() && isPrivateIp(clientIpNorm)) {
            const deviceName = (msg.name || 'iPhone').trim().slice(0, 64) || 'iPhone';
            const platform = (msg.platform || 'Browser').trim().slice(0, 32) || 'Browser';
            const { record } = deviceStore.registerOrReplaceDevice(
              msg.deviceId,
              msg.credential,
              deviceName,
              platform,
              { pairedVia: 'lan' }
            );
            if (record.signalingTokenHash && signalingClient) {
              signalingClient.addClientToken(record.signalingTokenHash);
            }
            console.log(
              `[TrustedNetwork] Auto-registered trusted device "${record.name}" (${record.deviceId}) from private IP ${clientIp}`
            );
            broadcastDevices();
            completeAuthentication(record.deviceId, record.name);
            return;
          }

          cleanup();
          ws.close(4001, 'Unauthorized: Invalid or revoked device credential');
          return;
        }

        // Per-connection token bucket rate limit check
        const rateResult = rateLimiter.check(msg.type);
        if (!rateResult.ok) {
          if (rateResult.closeConnection) {
            ws.close(
              WS_CLOSE_POLICY_VIOLATION,
              rateResult.reason || 'Rate limit exceeded: sustained flood'
            );
          }
          return;
        }

        const isViewOnlyActive = Boolean((ws as any).isViewOnly);
        if (isInputPaused || isViewOnlyActive) {
          const inputTypes = [
            'move',
            'click',
            'button',
            'scroll',
            'abs_move',
            'abs_click',
            'abs_button',
            'key',
            'text',
            'quick_action',
          ];
          if (inputTypes.includes(msg.type)) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  error: isViewOnlyActive
                    ? 'View-only mode is active'
                    : 'Remote input is paused by PC operator',
                })
              );
            }
            return;
          }
        }

        switch (msg.type) {
          case 'auth':
            // Already authenticated; ignore duplicate auth
            break;

          case 'logout':
            cleanup();
            ws.close(1000, 'User logged out');
            break;

          case 'device_list':
            ws.send(JSON.stringify({ type: 'devices', list: deviceStore.listDevices() }));
            break;

          case 'device_rename':
            deviceStore.renameDevice(msg.deviceId, msg.name);
            broadcastDevices();
            break;

          case 'device_revoke':
            revokeDevice(msg.deviceId);
            break;

          case 'device_revoke_all':
            revokeAll(msg.exceptCurrent ? authenticatedDeviceId || undefined : undefined);
            break;

          case 'server_pong':
            if (authenticatedDeviceId && typeof msg.t === 'number') {
              const rtt = Math.max(1, Math.round(Date.now() - msg.t));
              recordDeviceLatency(authenticatedDeviceId, rtt);
            }
            break;

          case 'battery':
            if (authenticatedDeviceId) {
              phoneBatteryByDevice.set(authenticatedDeviceId, {
                percent: msg.percent,
                charging: msg.charging ?? null,
              });
              broadcastDashboardEvent('devices_update', getEnrichedDeviceList());
            }
            break;

          case 'tail_logs':
            if (ws.readyState === WebSocket.OPEN) {
              const limit = Math.min(200, typeof msg.limit === 'number' ? msg.limit : 50);
              const entries = serverLogger.getEntries(0, limit);
              ws.send(JSON.stringify({ type: 'tail_logs_response', entries }));
            }
            break;

          case 'ping':
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
              lastLatency = Math.max(1, Math.round(Date.now() - msg.t));
              if (authenticatedDeviceId) {
                const hist = latencyHistoryByDevice.get(authenticatedDeviceId);
                if (!hist || hist.length === 0) {
                  recordDeviceLatency(authenticatedDeviceId, lastLatency);
                }
              }
            }
            break;

          case 'move':
            // Coalesced per connection (~8ms flush, float carry, capped +/-200)
            coalescer?.addMove(msg.dx, msg.dy);
            const now = Date.now();
            if (now - lastMoveLogTime >= 250) {
              lastMoveLogTime = now;
              recordEvent('move', `dx: ${msg.dx.toFixed(1)}, dy: ${msg.dy.toFixed(1)}`);
            }
            break;

          case 'click':
            // Immediate click execution
            await handleClick(msg.button);
            recordEvent('click', `button: ${msg.button}`);
            break;

          case 'button':
            // Mouse button down / up for dragging
            await handleButton(msg.button, msg.state);
            recordEvent('button', `${msg.button} ${msg.state}`);
            break;

          case 'scroll':
            // Scrolled per connection with float carry and unit scaling
            await scroller?.scroll(msg.dy, msg.dx);
            recordEvent(
              'scroll',
              `dy: ${msg.dy.toFixed(1)}${msg.dx !== 0 ? ` dx: ${msg.dx.toFixed(1)}` : ''}`
            );
            break;

          case 'media':
            // Universal Media Action (scoped to session if provided)
            const mediaRes = await mediaManager.handleMediaCommand(
              msg.action,
              undefined,
              (msg as any).sessionId
            );
            recordEvent('media', `${msg.action} (Tier ${mediaRes.tier}, ${mediaRes.latencyMs}ms)`);
            break;

          case 'seekby':
            // Seek relative seconds (positive or negative)
            const seekByRes = await mediaManager.handleMediaCommand(
              'seekby',
              msg.seconds,
              (msg as any).sessionId
            );
            recordEvent(
              'media',
              `seekby ${msg.seconds}s (Tier ${seekByRes.tier}, ${seekByRes.latencyMs}ms)`
            );
            break;

          case 'seekto':
            // Seek absolute position
            const seekToRes = await mediaManager.handleMediaCommand(
              'seekto',
              msg.position,
              (msg as any).sessionId
            );
            recordEvent(
              'media',
              `seekto ${msg.position}s (Tier ${seekToRes.tier}, ${seekToRes.latencyMs}ms)`
            );
            break;

          case 'session':
            // Pick active SMTC media session
            await mediaManager.handleMediaCommand('session', msg.id);
            recordEvent('media', `session ${msg.id}`);
            break;

          case 'setvolume':
            // Direct master volume scalar (0-100)
            await mediaManager.handleMediaCommand('setvolume', msg.level);
            recordEvent('media', `setvolume ${msg.level}%`);
            break;

          case 'getvolume':
            const volRes = await mediaManager.handleMediaCommand('getvolume');
            if (ws.readyState === WebSocket.OPEN && volRes) {
              ws.send(JSON.stringify({ type: 'volume', volume: volRes.detail }));
            }
            break;

          case 'desktop_monitors': {
            const list = MonitorService.listMonitors(true);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'desktop_monitors', monitors: list }));
            }
            break;
          }

          case 'desktop_start': {
            if (msg.viewOnly !== undefined) {
              (ws as any).isViewOnly = Boolean(msg.viewOnly);
            }
            recordEvent(
              'connect',
              `Desktop stream request (preset: ${msg.preset || 'balanced'}, codec: ${msg.codec || 'h264'}, monitor: ${msg.monitorId || 'primary'}, viewOnly: ${(ws as any).isViewOnly || false})`
            );
            const startRes = await streamService.startSession({
              monitorId: msg.monitorId,
              preset: msg.preset,
              customScale: msg.customScale,
              customFps: msg.customFps,
              codec: msg.codec,
            });
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'desktop_status',
                  state: streamService.getState(),
                  backend: streamService.getActiveBackend(),
                  monitor: startRes.monitor,
                  stats: streamService.getStats(),
                  error: startRes.error,
                })
              );
            }
            break;
          }

          case 'desktop_stop': {
            recordEvent('disconnect', 'Desktop stream stop requested');
            await streamService.stopSession('Client requested stop');
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'desktop_status',
                  state: 'stopped',
                })
              );
            }
            break;
          }

          case 'set_view_only': {
            (ws as any).isViewOnly = Boolean(msg.viewOnly);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'view_only_status',
                  viewOnly: (ws as any).isViewOnly,
                })
              );
            }
            recordEvent(
              'security',
              `Client view-only mode ${(ws as any).isViewOnly ? 'ENABLED' : 'DISABLED'}`
            );
            break;
          }

          case 'abs_move': {
            handleAbsMove(msg.x, msg.y, msg.monitorId);
            break;
          }

          case 'abs_click': {
            await handleAbsClick(msg.button, msg.count, msg.x, msg.y, msg.monitorId);
            recordEvent('click', `abs_click ${msg.button} x${msg.count || 1}`);
            break;
          }

          case 'abs_button': {
            await handleAbsButton(msg.button, msg.state, msg.x, msg.y, msg.monitorId);
            recordEvent('button', `abs_button ${msg.button} ${msg.state}`);
            break;
          }

          case 'key': {
            await handleKey(msg.key, msg.action, msg.modifiers);
            recordEvent(
              'move',
              `key: ${msg.key} ${msg.action || 'tap'}${
                msg.modifiers?.length ? ` (${msg.modifiers.join('+')})` : ''
              }`
            );
            break;
          }

          case 'text': {
            await handleText(msg.text);
            recordEvent('move', `text (${msg.text.length} chars)`);
            break;
          }

          case 'screenshot_request': {
            if (!featureManager.isEnabled('screenshot')) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'screenshot_response',
                    success: false,
                    error: 'Screenshot feature is disabled on PC dashboard',
                  })
                );
              }
              break;
            }
            const result = await screenshotService.capture({
              target: msg.target,
              monitorId: msg.monitorId,
              includeCursor: msg.includeCursor,
            });
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'screenshot_response',
                  ...result,
                })
              );
            }
            break;
          }

          case 'stats_subscribe': {
            const subId = `${clientIp}_${authenticatedDeviceId || 'client'}`;
            statsService.subscribe(subId, (sample) => {
              if (ws.readyState === WebSocket.OPEN) {
                try {
                  ws.send(JSON.stringify({ type: 'stats_data', data: sample }));
                } catch {}
              }
            });
            break;
          }

          case 'stats_unsubscribe': {
            const subId = `${clientIp}_${authenticatedDeviceId || 'client'}`;
            statsService.unsubscribe(subId);
            break;
          }

          case 'clipboard_get': {
            if (!featureManager.isEnabled('clipboard')) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'clipboard_error',
                    error: 'Clipboard feature is disabled on PC dashboard',
                  })
                );
              }
              break;
            }
            const clip = await clipboardService.getPcClipboard();
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'clipboard_data',
                  text: clip.text,
                  length: clip.length,
                })
              );
            }
            break;
          }

          case 'clipboard_set': {
            if (!featureManager.isEnabled('clipboard')) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'clipboard_error',
                    error: 'Clipboard feature is disabled on PC dashboard',
                  })
                );
              }
              break;
            }
            const setRes = await clipboardService.setPcClipboard(msg.text);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'clipboard_ack',
                  success: setRes.success,
                })
              );
            }
            break;
          }

          case 'clipboard_set_and_paste': {
            if (!featureManager.isEnabled('clipboard')) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'clipboard_error',
                    error: 'Clipboard feature is disabled on PC dashboard',
                  })
                );
              }
              break;
            }
            const pasteRes = await clipboardService.setPcClipboard(msg.text);
            if (pasteRes.success) {
              await handleKey('v', 'tap', ['ctrl']);
            }
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'clipboard_ack',
                  success: pasteRes.success,
                })
              );
            }
            break;
          }

          case 'clipboard_clear_history': {
            clipboardService.clearHistory();
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'clipboard_history', history: [] }));
            }
            break;
          }

          case 'quick_action': {
            if (!featureManager.isEnabled('quickActions') && msg.action !== 'cancel_shutdown') {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'action_result',
                    success: false,
                    action: msg.action,
                    error: 'Quick Actions feature is disabled on PC dashboard',
                  })
                );
              }
              break;
            }
            if (msg.action === 'launch_app' && !featureManager.isEnabled('launcher')) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'action_result',
                    success: false,
                    action: msg.action,
                    error: 'App Launcher is disabled on PC dashboard',
                  })
                );
              }
              break;
            }
            const actionRes = await quickActionService.executeAction(msg.action, msg.payload);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'action_result',
                  ...actionRes,
                })
              );
            }
            break;
          }

          case 'launcher_list': {
            if (!featureManager.isEnabled('launcher')) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'launcher_list', entries: [] }));
              }
              break;
            }
            const entries = quickActionService.getLauncherEntries();
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'launcher_list', entries }));
            }
            break;
          }

          case 'features_get': {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'features_status',
                  flags: featureManager.getFlags(),
                })
              );
            }
            break;
          }
        }
      } catch {
        // Ignore parse errors or handler rejections; never crash
      }
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const signalingUrl = (process.env.AEROKIN_SIGNALING_URL || '').trim();
  if (signalingUrl) {
    try {
      signalingClient = new SignalingClient({
        signalingUrl,
        pcId: deviceStore.getPcId(),
        agentSecret: deviceStore.getAgentSecret(),
        clientTokenHashes: deviceStore.getSignalingTokenHashes(),
        onRegistered: (iceServers) => {
          console.log(
            `[Remote] Registered with signaling server at ${signalingUrl}. ${iceServers.length} ICE servers.`
          );
          broadcastDashboardEvent('webrtc_status', {
            pcId: deviceStore.getPcId(),
            signalingUrl,
            signalingConnected: true,
            turnConfigured: !!(
              process.env.AEROKIN_COTURN_HOST || process.env.AEROKIN_SIGNALING_URL
            ),
          });
        },
        onStatusChange: (connected) => {
          broadcastDashboardEvent('webrtc_status', {
            pcId: deviceStore.getPcId(),
            signalingUrl,
            signalingConnected: connected,
            turnConfigured: !!(
              process.env.AEROKIN_COTURN_HOST || process.env.AEROKIN_SIGNALING_URL
            ),
          });
        },
      });
    } catch (e: any) {
      console.warn(
        `[Remote] Could not connect to signaling server at ${signalingUrl}:`,
        e?.message
      );
    }
  }

  httpsServer.on('close', () => {
    clearInterval(serverPingInterval);
    serverLogger.off('entry', onLogEntry);
    signalingClient?.close();
  });

  httpsServer.listen(config.port, '0.0.0.0');

  return {
    httpsServer,
    wss,
    desktopWss,
    streamService,
    mediaManager,
    deviceStore,
    pairingManager,
    featureManager,
    statsService,
    clipboardService,
    screenshotService,
    quickActionService,
    signalingClient,
    hotSwapCertificate,
    isInputPaused: () => isInputPaused,
    setInputPaused,
    revokeDevice,
    revokeAll,
    broadcastDevices,
  };
}
