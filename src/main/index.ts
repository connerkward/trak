import * as electron from 'electron';
import type { Tray as TrayType, BrowserWindow as BrowserWindowType } from 'electron';
const { app, BrowserWindow, Tray, Menu, ipcMain, Notification, powerMonitor, dialog, shell, nativeImage, screen, clipboard } = electron;
import * as fs from 'fs';
import * as path from 'path';
import { exec } from 'child_process';
import { GoogleCalendarServiceSimple } from './services/GoogleCalendarService';
import { TimerService } from './services/timerService';
import { FocusService } from './services/focusService';
import { presetLabel } from '../shared/focusFormat';
import { SimpleStore } from './services/StorageService';
import type { FocusAction, FocusSettingsInput } from '../shared/types';
import { serviceContainer, SERVICE_TOKENS } from './utils/ServiceContainer';
import { bootstrapServices, initializeUserContext, setupOAuthEventListeners, cleanupServices } from './bootstrap';

// Import native ASWebAuthenticationSession module (lazy loaded after app is ready)
let asWebAuthSession: any = null;

// Load environment variables from .env file
import dotenv from 'dotenv';

// Load .env file - handle both development and production paths
// Check for electron-vite development or original build system
// isDev = true for: pnpm dev (unpackaged) or dist:mac:dev builds (has devMode in package.json)
// Production builds (dist:mac, dist:mas) will have isDev = false
let isDev = !app.isPackaged;
if (app.isPackaged) {
  try {
    // In packaged builds, try to read package.json to check for devMode flag
    const packagePath = path.join(app.getAppPath(), 'package.json');
    if (fs.existsSync(packagePath)) {
      const appPackage = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      isDev = appPackage.devMode === true;
    }
  } catch (e) {
    // If we can't read package.json, assume production
    console.log('Could not read package.json, assuming production build');
  }
}
console.log('🔍 Development mode check:', { isDev, isPackaged: app.isPackaged, NODE_ENV: process.env.NODE_ENV, __dirname });
let envPath: string;

if (isDev) {
  // Development: electron-vite (out/main) or original (dist/desktop) -> app root
  envPath = path.join(__dirname, '..', '..', '.env');
} else {
  // Production: app.asar -> app root (when asar is disabled)
  envPath = path.join(process.resourcesPath, 'app', '.env');
}

dotenv.config({ path: envPath });

// Debug: Log if environment variables are loaded
console.log('Environment check:', {
  isDev,
  hasClientId: !!process.env.GOOGLE_CLIENT_ID,
  hasClientSecret: !!process.env.GOOGLE_CLIENT_SECRET,
  envPath,
  clientIdLength: process.env.GOOGLE_CLIENT_ID?.length || 0,
  clientSecretLength: process.env.GOOGLE_CLIENT_SECRET?.length || 0
});

let tray: (TrayType & { clickTimeout?: NodeJS.Timeout }) | null = null;
let mainWindow: BrowserWindowType | null = null;
let settingsWindow: BrowserWindowType | null = null;
let lastAuthRequestingWindowId: number | null = null;
let authFlowActive = false;

// Services - now managed by DI container
let googleCalendarService: GoogleCalendarServiceSimple;
let timerService: TimerService;
let focusService: FocusService;
let focusInterval: NodeJS.Timeout | null = null;
let trayKey = '';
let prefs: SimpleStore;

// Storage file watcher for MCP changes
let storageWatcher: fs.FSWatcher | null = null;

// MCP HTTP polling for zero-latency updates
let mcpPollInterval: NodeJS.Timeout | null = null;
let lastKnownMcpTimestamp = 0;

// Dev preference for OAuth flow method (null = auto fallback, only used in dev builds)
let devOAuthMethod: 'execOpen' | 'manual' | null = null;

// Helper function to notify all windows of data changes
function notifyAllWindows(event: string): void {
  BrowserWindow.getAllWindows().forEach(window => {
    if (!window.isDestroyed()) {
      window.webContents.send(event);
    }
  });
}

function restoreAuthRequestingWindow() {
  if (!lastAuthRequestingWindowId) return;

  try {
    const requestingWindow = BrowserWindow.fromId(lastAuthRequestingWindowId);

    if (!requestingWindow || requestingWindow.isDestroyed()) {
      lastAuthRequestingWindowId = null;
      return;
    }

    // For settings window or other windows, just show and focus them
    if (settingsWindow && !settingsWindow.isDestroyed() && requestingWindow.id === settingsWindow.id) {
      settingsWindow.show();
      settingsWindow.focus();
    } else if (requestingWindow.id !== mainWindow?.id) {
      requestingWindow.show();
      requestingWindow.focus();
    }
    // For main window, do nothing - let the user open it via tray when they want
    // This prevents the window from jumping Spaces or appearing unexpectedly
  } catch (err) {
    console.warn('Failed to restore auth requesting window', err);
  } finally {
    // Always clear the flag after attempting restore
    lastAuthRequestingWindowId = null;
  }
}

function completeAuthFlow(options?: { restore?: boolean }) {
  authFlowActive = false;
  if (options?.restore) {
    restoreAuthRequestingWindow();
  }
}

// Load native ASWebAuthenticationSession module
function loadASWebAuthSession() {
  if (asWebAuthSession) return; // Already loaded

  try {
    const modulePath = app.isPackaged
      ? path.join(process.resourcesPath, 'native', 'aswebauthsession')
      : path.join(__dirname, '../../native/aswebauthsession');
    asWebAuthSession = require(modulePath);
    console.log('✓ ASWebAuthenticationSession native module loaded');
  } catch (err) {
    console.warn('ASWebAuthenticationSession native module not available, will use fallback OAuth method');
    console.warn('Error:', err);
  }
}

// Helper function to open URLs - prefers shell.openExternal for MAS builds (sandbox-friendly)
// Falls back to exec('open') if shell.openExternal fails
// If devOAuthMethod is set (dev builds only), use that specific method instead
async function openUrlInBrowser(url: string): Promise<{ success: boolean; url?: string }> {
  // If dev method is set (only in dev builds), use it directly
  if (isDev && devOAuthMethod === 'execOpen') {
    try {
      console.log('[Dev] Using exec("open") method');
      await new Promise<void>((resolve, reject) => {
        exec(`open "${url}"`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return { success: true };
    } catch (error) {
      console.error('[Dev] exec("open") failed:', error);
      return { success: false, url };
    }
  }
  
  if (isDev && devOAuthMethod === 'manual') {
    console.log('[Dev] Using manual method - returning URL');
    return { success: false, url };
  }

  // Production: Try shell.openExternal first (works better in MAS sandbox)
  // Then fall back to exec('open') if needed
  try {
    console.log('Attempting to open URL via shell.openExternal (sandbox-friendly)...');
    await shell.openExternal(url);
    console.log('✓ URL opened via shell.openExternal');
    return { success: true };
  } catch (shellError) {
    console.warn('shell.openExternal failed, trying exec("open") fallback:', shellError);
    
    try {
      console.log('Attempting to open URL via exec("open")...');
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('Timeout opening URL via exec("open")'));
        }, 5000); // 5 second timeout
        
        exec(`open "${url}"`, (error) => {
          clearTimeout(timeout);
          if (error) reject(error);
          else resolve();
        });
      });
      console.log('✓ URL opened via exec("open")');
      return { success: true };
    } catch (execError) {
      console.error('Both shell.openExternal and exec("open") failed:', execError);
      // Return URL for manual opening
      return { success: false, url };
    }
  }
}

async function loadMcpServerBundle(): Promise<Buffer> {
  // Use pre-bundled MCP server (bundled at build time, not runtime)
  // This avoids esbuild runtime issues in MAS sandbox
  const searchPaths = [
    path.join(__dirname, 'mcp-server.js'),
    path.join(__dirname, '..', 'mcp-server.js'),
    path.join(app.getAppPath(), 'out', 'main', 'mcp-server.js'),
    path.join(app.getAppPath(), 'dist', 'main', 'mcp-server.js'),
    path.join(app.getAppPath(), 'dist-electron', 'main', 'mcp-server.js'),
  ];

  console.log('[MCP] Searching for pre-bundled MCP server in:', searchPaths);

  for (const candidate of searchPaths) {
    try {
      if (fs.existsSync(candidate)) {
        console.log('[MCP] Found MCP server at:', candidate);
        const content = fs.readFileSync(candidate);
        console.log('[MCP] Loaded MCP server bundle:', content.length, 'bytes');
        return content;
      }
    } catch (error) {
      console.warn('[MCP] Failed to read MCP server at:', candidate, error);
    }
  }

  throw new Error('Unable to locate pre-bundled MCP server. Run `npm run build` to generate it.');
}

async function initializeServices() {
  try {
    // Bootstrap all services with dependency injection
    bootstrapServices();
    setupOAuthEventListeners();
    
    // Get service instances from container
    googleCalendarService = serviceContainer.get<GoogleCalendarServiceSimple>(SERVICE_TOKENS.GoogleCalendarService);
    timerService = serviceContainer.get<TimerService>(SERVICE_TOKENS.TimerService);
    
    focusService = new FocusService(new SimpleStore({ name: 'dingo-track-focus' }), timerService, () => {
      notifyAllWindows('data-changed');
      updateTray();
    });
    googleCalendarService.setAuthFailureCallback((message) => {
      authFlowActive = false;
      BrowserWindow.getAllWindows().forEach(w => w.webContents.send('oauth-failed', message));
      showMainWindow();
    });

    // Set up auth success callback to notify all windows
    googleCalendarService.setAuthSuccessCallback(() => {
      console.log('🔐 Auth success callback triggered - setting timer service user and notifying all windows');
      
      authFlowActive = false;
      // IMMEDIATELY set the timer service user to prevent race condition
      const currentUserId = googleCalendarService.getCurrentUserId();
      if (currentUserId) {
        timerService.setCurrentUser(currentUserId);
        console.log('Timer service user set to:', currentUserId);
      } else {
        console.error('No current user ID available after auth!');
      }
      
      // Notify all windows that OAuth completed successfully
      notifyAllWindows('oauth-success');

      // Restore focus to the window that initiated OAuth
      try {
        const targetId = lastAuthRequestingWindowId;
        lastAuthRequestingWindowId = null; // reset

        if (targetId) {
          const target = BrowserWindow.getAllWindows().find(w => w.id === targetId) || null;
          if (target && !target.isDestroyed()) {
            if (settingsWindow && target.id === settingsWindow.id) {
              settingsWindow.show();
              settingsWindow.focus();
            } else if (mainWindow && target.id === mainWindow.id) {
              // If the menu bar window initiated the flow, show it in place
              showMainWindow();
            } else {
              target.show();
              target.focus();
            }
            return;
          }
        }

        // Fallback: focus app and show main window
        app.focus({ steal: true } as any);
        if (mainWindow && !mainWindow.isDestroyed()) {
          showMainWindow();
        }
      } catch (e) {
        console.warn('Focus restore failed:', e);
      }
    });
    
    // Initialize user context if already authenticated
    await initializeUserContext(isDev);

    // Set up MCP file watcher (fallback) and HTTP polling (primary, zero-latency)
    setupStorageWatcher();
    setupMcpPolling();

  } catch (error) {
    console.error('Failed to initialize services:', error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('Error details:', errorMessage);
    
    // Show error dialog to user
    dialog.showErrorBox(
      'Initialization Error', 
      `Failed to start Dingo Track due to missing dependencies.\n\nError: ${errorMessage}\n\nPlease reinstall the application.`
    );
    
    // Exit the app
    app.quit();
    process.exit(1);
  }
}

// A ring that empties as the limit runs down, drawn as a template image so macOS tints it.
const ringImages = new Map<number, Electron.NativeImage>();
const RING_STEPS = 60; // one per 6 degrees, like minute marks
function ringImage(left: number): Electron.NativeImage {
  const step = Math.ceil(left * RING_STEPS);
  const cached = ringImages.get(step);
  if (cached) return cached;
  const size = 36; // 18pt at 2x, the height of a menu bar icon
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = x + 0.5 - size / 2, dy = y + 0.5 - size / 2, r = Math.hypot(dx, dy);
    const edge = Math.min(1, Math.max(0, 14 - r)) * Math.min(1, Math.max(0, r - 9));
    const angle = (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1; // clockwise from the top
    pixels[(y * size + x) * 4 + 3] = Math.round(255 * edge * (angle < step / RING_STEPS ? 1 : 0.3));
  }
  const image = nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 });
  image.setTemplateImage(true);
  ringImages.set(step, image);
  return image;
}

function trayIconPath() {
  return path.join(__dirname, '../../assets', process.platform === 'darwin' ? 'tray-iconTemplate.png' : 'tray-icon.png');
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const { text, left } = focusService.trayView();
  const icon = left === null ? 'dog' : String(Math.ceil(left * RING_STEPS));
  if (trayKey === `${icon} ${text}`) return;
  trayKey = `${icon} ${text}`;
  tray.setImage(left === null ? trayIconPath() : ringImage(left));
  tray.setTitle(text ? ` ${text}` : '', { fontType: 'monospacedDigit' });
  tray.setToolTip(focusService.current()?.name ?? 'Dingo Track');
}

// Once a second (the clock's resolution): finish countdowns and redraw the menu bar.
// It reads state, so it covers starts and stops from the popover, menu and MCP alike.
async function focusTick() {
  try {
    const finished = await focusService.tick();
    if (finished) {
      const logged = focusService.get().logged;
      new Notification({
        title: finished.phase === 'focus' ? `${finished.taskName}: time is up` : 'Break over',
        body: finished.phase === 'focus'
          ? (logged?.status === 'failed' ? 'The calendar event could not be saved.' : `${logged?.minutes ?? ''} min logged to your calendar.`)
          : 'Start a task when ready.',
        silent: !focusService.get().sound
      }).show();
    }
    updateTray();
  } catch (error) {
    console.error('Focus tick failed:', error);
  }
}

function startFocusClock() {
  focusInterval = setInterval(focusTick, 1000);
  powerMonitor.on('resume', focusTick);
  focusTick();
}

// Storage file watcher setup - watches timer storage for MCP changes
function setupStorageWatcher() {
  try {
    const storageDir = app.getPath('userData');
    const timerFile = 'dingo-track-timers.json';

    console.log('🔔 Setting up storage watcher at:', storageDir);

    // Watch the entire directory for changes to the timer file
    storageWatcher = fs.watch(storageDir, (eventType, filename) => {
      if (filename === timerFile || filename === `${timerFile}.tmp`) {
        // Timer storage was modified (by MCP server or internally)
        console.log('📁 Storage file changed, refreshing all windows');

        // Debounce: wait a bit to ensure file write is complete
        setTimeout(() => {
          // Reload activeTimers from storage (MCP might have changed them)
          timerService.reloadActiveTimers();

          // Notify all windows to refresh their data
          notifyAllWindows('data-changed');
        }, 150);
      }
    });

    console.log('✅ Storage watcher started');
  } catch (error) {
    console.error('Failed to setup storage watcher:', error);
  }
}

// MCP HTTP polling setup - polls MCP server for instant updates (standard MCP pattern)
function setupMcpPolling() {
  const MCP_HTTP_PORT = 3123;
  const POLL_INTERVAL_MS = 500; // Poll every 500ms for near-instant updates

  console.log('🌐 Setting up MCP HTTP polling on port', MCP_HTTP_PORT);

  mcpPollInterval = setInterval(async () => {
    try {
      const response = await fetch(`http://localhost:${MCP_HTTP_PORT}/last-change`);
      if (!response.ok) return; // MCP server not running, that's okay

      const data = await response.json() as { timestamp: number };

      // Check if timestamp changed (MCP made an update)
      if (data.timestamp > lastKnownMcpTimestamp) {
        const latency = Date.now() - data.timestamp;
        console.log(`⚡ MCP change detected via HTTP polling! Timestamp: ${data.timestamp}, Latency: ${latency}ms`);
        lastKnownMcpTimestamp = data.timestamp;

        // Reload activeTimers from storage (MCP might have changed them)
        timerService.reloadActiveTimers();

        // Immediately notify all windows
        const windows = BrowserWindow.getAllWindows();
        console.log(`   📢 Notifying ${windows.length} window(s) of data change`);
        notifyAllWindows('data-changed');
      }
    } catch (error) {
      // MCP server not running or unreachable - this is normal if MCP isn't active
      // No need to log errors, just silently skip
    }
  }, POLL_INTERVAL_MS);

  console.log('✅ MCP HTTP polling started');
}

function createTray(): void {
  // Use Electron template naming on macOS
  const isMac = process.platform === 'darwin';
  const fileName = isMac ? 'tray-iconTemplate.png' : 'tray-icon.png';
  const iconPath = path.join(__dirname, '../../assets', fileName);
  console.log('Loading tray icon from:', iconPath);
  if (!fs.existsSync(iconPath)) {
    console.error('Tray icon not found:', iconPath);
    return;
  }
  // Pass the file path directly; Electron will handle template naming on macOS
  tray = new Tray(iconPath);
  tray.setToolTip('Dingo Track');

  // Create main window when tray is clicked
  tray.on('click', (event, bounds) => {
    // Prevent double-click issues by debouncing
    if (tray && tray.clickTimeout) {
      clearTimeout(tray.clickTimeout);
    }
    
    if (tray) {
      tray.clickTimeout = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isVisible()) {
          hideMainWindowWithAnimation();
        } else {
          showMainWindow(bounds);
        }
      } else {
        createMainWindow(bounds);
      }
    }, 50);
    }
  });

  // Right-click context menu with timer controls and quit option
  tray.on('right-click', () => {
    const menuItems: Electron.MenuItemConstructorOptions[] = [];
    const focus = focusService.get();
    const current = focusService.current();
    const act = (action: FocusAction, seconds?: number) => () => { focusService.act(action, seconds).catch(console.error); };

    if (focus.phase === 'break') {
      menuItems.push({ label: 'End break', click: act('stop') }, { type: 'separator' });
    } else if (current || focus.pausedRemainingSec !== null) {
      if (current) menuItems.push({ label: `Stop and log ${current.name}`, click: act('stop') });
      if (focus.endsAt !== null) menuItems.push({ label: 'Pause', click: act('pause') });
      else if (focus.pausedRemainingSec !== null) menuItems.push({ label: `Resume ${focus.taskName}`, click: act('resume') });
      else menuItems.push({ label: 'Stop after', submenu: focus.focusPresets.map(sec => ({ label: presetLabel(sec), click: act('limit', sec) })) });
      menuItems.push({ type: 'separator' });
    }
    const others = timerService.getAllTimers().filter(timer => timer.name !== current?.name);
    others.forEach(timer => menuItems.push({ label: `Start ${timer.name}`, click: () => { focusService.start(timer.name).catch(console.error); } }));
    if (others.length) menuItems.push({ type: 'separator' });

    // Add settings option
    menuItems.push({
      label: 'Settings',
      click: () => {
        createSettingsWindow();
        // Hide the main window when settings opens
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          hideMainWindowWithAnimation();
        }
      }
    });
    
    menuItems.push({ type: 'separator' });
    
    // Add quit option
    menuItems.push({
      label: 'Quit',
      click: () => {
        app.quit();
      }
    });
    
    const contextMenu = Menu.buildFromTemplate(menuItems);
    tray?.popUpContextMenu(contextMenu);
  });
}

function createMainWindow(trayBounds?: Electron.Rectangle): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showMainWindow(trayBounds);
    return;
  }

  // Load custom app icon
  const appIconPath = path.join(__dirname, '../../assets/app-icon.png');
  const appIcon = nativeImage.createFromPath(appIconPath);

  mainWindow = new BrowserWindow({
    width: 300,
    height: 420,
    resizable: false,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    vibrancy: 'sidebar',
    skipTaskbar: true,
    focusable: true,
    icon: appIcon,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, '..', 'preload', 'index.js')
    },
    show: false
  });

  // Make window appear on current Space instead of switching Spaces
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  // Load the main renderer HTML
  if (isDev) {
    mainWindow.loadURL('http://localhost:5173/main/');
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/main/index.html'));
  }
  
  // Handle keyboard shortcuts
  mainWindow.webContents.on('before-input-event', (event, input) => {
    // Close window with Escape key
    if (input.key === 'Escape' && input.type === 'keyDown') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        hideMainWindowWithAnimation();
      }
    }
  });

  mainWindow.once('ready-to-show', () => {
    showMainWindow(trayBounds);
    
    // Force data refresh when main window opens
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        notifyAllWindows('data-changed');
        console.log('📡 Sent initial data-changed to main window on open');
      }
    }, 200);
  });

  // Handle losing focus/clicking outside - with delay to prevent immediate closing
  const handleMainWindowBlur = () => {
    if (authFlowActive) {
      console.log('Auth flow active - keeping main window visible despite blur');
      return;
    }
    if (mainWindow && !mainWindow.webContents.isDevToolsOpened()) {
      // Add a delay to allow for tray icon click completion
      setTimeout(() => {
        // Only hide if window is still not focused and visible
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused() && 
            mainWindow.isVisible() && !mainWindow.webContents.isDevToolsOpened()) {
          hideMainWindowWithAnimation();
        }
      }, 150); // Increased delay to allow tray click to complete
    }
  };

  mainWindow.on('blur', handleMainWindowBlur);

  mainWindow.on('closed', () => {
    // Clean up event listener
    mainWindow?.removeListener('blur', handleMainWindowBlur);
    mainWindow = null;
  });
}



function showMainWindow(providedTrayBounds?: Electron.Rectangle): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(providedTrayBounds);
    return;
  }

  const trayBounds = providedTrayBounds || tray?.getBounds();
  const windowBounds = mainWindow.getBounds();
  
  if (trayBounds) {
    // Get the current display
    const display = screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y });
    const { workArea } = display;
    
    // Calculate ideal position (centered under tray icon)
    let x = Math.round(trayBounds.x + (trayBounds.width / 2) - (windowBounds.width / 2));
    let y = Math.round(trayBounds.y + trayBounds.height + 5);
    
    // Handle screen edge detection and adjustment
    // Right edge
    if (x + windowBounds.width > workArea.x + workArea.width) {
      x = workArea.x + workArea.width - windowBounds.width - 10;
    }
    
    // Left edge
    if (x < workArea.x) {
      x = workArea.x + 10;
    }
    
    // Bottom edge - position above tray if not enough space below
    if (y + windowBounds.height > workArea.y + workArea.height) {
      y = trayBounds.y - windowBounds.height - 5;
    }
    
    // Top edge fallback
    if (y < workArea.y) {
      y = workArea.y + 10;
    }
    
    mainWindow.setPosition(x, y);
  }
  
  // Smooth animation on show
  mainWindow.setOpacity(0);
  mainWindow.show();
  mainWindow.focus();
  
  // Fade in animation
  let opacity = 0;
  const fadeIn = setInterval(() => {
    opacity += 0.1;
    if (opacity >= 1) {
      opacity = 1;
      clearInterval(fadeIn);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setOpacity(opacity);
    }
  }, 10);
}

function hideMainWindowWithAnimation(): void {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) {
    return;
  }

  // Fade out animation
  let opacity = 1;
  const fadeOut = setInterval(() => {
    opacity -= 0.15;
    if (opacity <= 0) {
      opacity = 0;
      clearInterval(fadeOut);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
        mainWindow.setOpacity(1); // Reset for next show
      }
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setOpacity(opacity);
    }
  }, 10);
}

function createSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }

  // Hide the main window when opening settings
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
  }

  settingsWindow = new BrowserWindow({
    width: 400,
    height: 500,
    resizable: false,
    title: 'Dingo Track Settings',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, '..', 'preload', 'index.js')
    },
    show: false
  });

  // Load the settings renderer HTML
  if (isDev) {
    settingsWindow.loadURL('http://localhost:5173/settings/');
  } else {
    settingsWindow.loadFile(path.join(__dirname, '../renderer/settings/index.html'));
  }

  settingsWindow.once('ready-to-show', () => {
    // Give the page a moment to load auth state before showing
    setTimeout(() => {
      settingsWindow?.show();
      // Force data refresh when settings window opens
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        notifyAllWindows('data-changed');
        console.log('📡 Sent initial data-changed to settings window on open');
      }
    }, 100);
  });

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

// Setup IPC handlers (called after app is ready and services are initialized)
function setupIPCHandlers() {
ipcMain.handle('get-calendars', async () => {
  try {
    const calendars = await googleCalendarService.getCalendars();
    
    // Sync timer service user state when calendars are available
    if (calendars.length > 0 && !timerService.getCurrentUserId()) {
      console.log('Calendars loaded, syncing timer service user state');
      timerService.setCurrentUser('default');
    }
    
    return calendars;
  } catch (error) {
    if (error instanceof Error && error.message.includes('No tokens available')) {
      console.log('No calendars available (user not authenticated yet)');
      return [];
    }
    throw error;
  }
});

ipcMain.handle('start-auth', async (event) => {
  try {
    const result = await googleCalendarService.authenticate();

    if (result.authUrl) {
      // Remember which window initiated the OAuth flow
      try {
        const win = BrowserWindow.fromWebContents(event.sender);
        lastAuthRequestingWindowId = win ? win.id : null;
      } catch {}

      // Load ASWebAuthenticationSession module if not already loaded
      if (!asWebAuthSession) {
        loadASWebAuthSession();
      }

      const hasASWebSession = asWebAuthSession && asWebAuthSession.isAvailable();

      // Use ASWebAuthenticationSession if available (required for Mac App Store)
      if (hasASWebSession) {
        authFlowActive = true;

        // Hide the main window before opening the auth window
        // This prevents the menu bar window from staying visible while the auth window is open
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          hideMainWindowWithAnimation();
        }

        try {
          console.log('Using ASWebAuthenticationSession for OAuth');
          const callbackUrl = await asWebAuthSession.startAuthSession(
            result.authUrl,
            'http' // callback URL scheme (just the scheme, not the full URL)
          );

          console.log('ASWebAuthenticationSession completed');
          showMainWindow(); // stays up (authFlowActive) until the token exchange reports back

          // The callback URL will be handled by the loopback server
          // Let it complete naturally - the server is already listening
          return { success: true };
        } catch (asError) {
          const asErrorMessage = asError instanceof Error ? asError.message : String(asError);
          console.error('ASWebAuthenticationSession error:', asErrorMessage);

          // If the user closed/cancelled the ASWebAuthenticationSession window,
          // don't fall back to the external browser — just surface the cancel state.
          if (asErrorMessage.toLowerCase().includes('cancel')) {
            googleCalendarService.cancelAuth();
            completeAuthFlow({ restore: true });
            return {
              success: false,
              cancelled: true,
              error: 'Authentication cancelled. Please try again when you are ready.'
            };
          }

          // Fall back to external browser only for real errors
          completeAuthFlow({ restore: true });
          return {
            success: false,
            error: 'Authentication failed to complete. Please try again.'
          };
        }
      }

      if (!hasASWebSession) {
        // Fallback: Try to open the auth URL in the default browser (with fallback chain)
        const openResult = await openUrlInBrowser(result.authUrl);

        if (openResult.success) {
          authFlowActive = true;
          // Browser opened successfully
          return { success: true };
        } else {
          // All automatic methods failed - copy URL to clipboard for manual opening
          if (openResult.url) {
            try {
              clipboard.writeText(openResult.url);
              console.log('✓ URL copied to clipboard');
            } catch (clipboardError) {
              console.warn('Failed to copy to clipboard:', clipboardError);
            }
          }
          completeAuthFlow({ restore: true });
          return {
            success: true,
            manualUrl: openResult.url,
            message: 'URL copied to clipboard! Please paste it into your browser to continue authentication.'
          };
        }
      }
    } else {
      throw new Error('Authentication failed: No auth URL generated');
    }
  } catch (error) {
    completeAuthFlow({ restore: true });
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('Authentication error:', errorMessage);
    
    // Provide user-friendly error messages for common MAS issues
    let userMessage = errorMessage;
    if (errorMessage.includes('EACCES') || errorMessage.includes('network permissions')) {
      userMessage = 'Network permissions required. Please check System Settings > Privacy & Security > Network permissions for Dingo Track.';
    } else if (errorMessage.includes('EADDRNOTAVAIL') || errorMessage.includes('sandbox')) {
      userMessage = 'Unable to start OAuth server. This may be due to App Store sandbox restrictions. Please try again or contact support.';
    } else if (errorMessage.includes('EADDRINUSE')) {
      userMessage = 'OAuth server port is in use. Please wait a moment and try again.';
    }
    
    // Return error details to renderer for user-friendly display
    return { 
      success: false, 
      error: userMessage 
    };
  }
});

ipcMain.handle('cancel-auth', async () => {
  try {
    // Cancel ASWebAuthenticationSession if available
    if (asWebAuthSession && asWebAuthSession.isAvailable()) {
      asWebAuthSession.cancelAuthSession();
    }

    // Also cancel the loopback server
    googleCalendarService.cancelAuth();
    completeAuthFlow({ restore: true });
    return { success: true };
  } catch (error) {
    console.error('Error cancelling auth:', error);
    return { success: false };
  }
});

ipcMain.handle('set-auth-code', async (event, authCode: string) => {
  try {
    const tokens = await googleCalendarService.setAuthCode(authCode);
    
    // Ensure both services have the same user set after auth
    const userId = googleCalendarService.getCurrentUserId();
    if (userId) {
      console.log('Setting current user after auth:', userId);
      timerService.setCurrentUser(userId);
    } else {
      console.error('No user ID available after setAuthCode!');
    }
    
    // Notify all windows that OAuth completed successfully
    notifyAllWindows('oauth-success');
    
    return true;
  } catch (error) {
    console.error('Error setting auth code:', error);
    return false;
  }
});

ipcMain.handle('logout', async () => {
  try {
    await googleCalendarService.logout();
    
    // Clear current user from both services
    googleCalendarService.setCurrentUser(null);
    timerService.setCurrentUser(null);
    
    // Notify all windows that logout completed
    notifyAllWindows('logout-success');
    
    return { success: true };
  } catch (error) {
    console.error('Logout error:', error);
    throw error;
  }
});

ipcMain.handle('get-all-timers', async () => {
  const currentUser = timerService.getCurrentUserId();
  const timers = timerService.getAllTimers();
  console.log(`📊 get-all-timers: currentUser="${currentUser}", timers count=${timers.length}`);
  return timers;
});

ipcMain.handle('get-active-timers', async () => {
  const activeTimers = timerService.getActiveTimers();
  console.log(`📊 get-active-timers: activeTimers=`, activeTimers);
  return activeTimers;
});

ipcMain.handle('add-timer', async (event, name: string, calendarId: string) => {
  console.log(`🔧 add-timer IPC handler called: name="${name}", calendarId="${calendarId}"`);
  
  try {
    const result = timerService.addTimer(name, calendarId);
    console.log(`✅ Timer added successfully:`, result);
    
    // Notify all windows of data change
    notifyAllWindows('data-changed');
    
    return result;
  } catch (error) {
    console.error(`❌ Error in add-timer handler:`, error);
    throw error;
  }
});

ipcMain.handle('save-timer', async (event, name: string, calendarId: string) => {
  try {
    const result = timerService.saveTimer(name, calendarId);
    
    // Notify all windows of data change
    notifyAllWindows('data-changed');
    
    return result;
  } catch (error) {
    console.error('Error in save-timer handler:', error);
    throw error;
  }
});

ipcMain.handle('rename-timer', async (event, oldName: string, newName: string, calendarId: string) => {
  try {
    const result = timerService.renameTimer(oldName, newName, calendarId);
    
    // Notify all windows of data change
    notifyAllWindows('data-changed');
    
    return result;
  } catch (error) {
    console.error('Error in rename-timer handler:', error);
    throw error;
  }
});

ipcMain.handle('delete-timer', async (event, name: string) => {
  try {
    const result = timerService.deleteTimer(name);
    
    // Notify all windows of data change
    notifyAllWindows('data-changed');
    
    return result;
  } catch (error) {
    console.error('Error in delete-timer handler:', error);
    throw error;
  }
});

ipcMain.handle('start-stop-timer', async (event, name: string) => {
  return name in timerService.getActiveTimers() ? focusService.act('stop') : focusService.start(name);
});

ipcMain.handle('get-focus', () => ({ ...focusService.get(), current: focusService.current() }));

ipcMain.handle('is-connected', () => googleCalendarService.isAuthenticated());

ipcMain.handle('focus-action', (event, action: FocusAction, seconds?: number) => focusService.act(action, seconds));

ipcMain.handle('save-focus-settings', (event, input: FocusSettingsInput) => {
  return focusService.saveSettings(input);
});

ipcMain.handle('open-settings', () => {
  console.log('open-settings IPC handler called');
  createSettingsWindow();
  // Hide the main window when settings opens
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    hideMainWindowWithAnimation();
  }
});

ipcMain.handle('hide-main-window', () => {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    hideMainWindowWithAnimation();
  }
});

ipcMain.handle('quit-app', () => {
  console.log('quit-app IPC handler called');
  app.quit();
});

// Open at login controls
ipcMain.handle('get-open-at-login', () => {
  try {
    const settings = app.getLoginItemSettings();
    return !!settings.openAtLogin;
  } catch {
    return false;
  }
});

ipcMain.handle('set-open-at-login', (event, enabled: boolean) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true });
    const settings = app.getLoginItemSettings();
    return !!settings.openAtLogin;
  } catch {
    return false;
  }
});

ipcMain.handle('open-login-items', async () => {
  if (process.platform === 'darwin') {
    // Open macOS System Settings to Login Items using shell.openExternal (MAS-safe)
    try {
      await shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension');
    } catch (err) {
      console.error('Failed to open Login Items:', err);
      // Fallback: try opening System Settings generally
      try {
        await shell.openExternal('x-apple.systempreferences:');
      } catch (fallbackErr) {
        console.error('Failed to open System Settings:', fallbackErr);
      }
    }
  } else {
    // For other platforms, just return (no-op)
    console.log('Login items settings not available on this platform');
  }
});

// Dock icon visibility (macOS only)
ipcMain.handle('get-dock-icon-visible', () => {
  if (process.platform !== 'darwin') return false;
  try {
    return app.dock.isVisible();
  } catch {
    return false;
  }
});

ipcMain.handle('set-dock-icon-visible', (event, visible: boolean) => {
  if (process.platform !== 'darwin') return false;
  try {
    if (visible) {
      // Ensure Dock icon uses the .icns asset when showing
      try {
        const icnsPath = path.join(__dirname, '../../assets/app-icon.icns');
        if (fs.existsSync(icnsPath)) {
          const iconImage = nativeImage.createFromPath(icnsPath);
          if (!iconImage.isEmpty()) {
            app.dock.setIcon(iconImage);
          }
        }
      } catch {}
      app.dock.show();
    } else {
      app.dock.hide();
      settingsWindow?.show(); // hiding the Dock icon also hides the app's windows
    }
    prefs.set('showDock', visible);
    return visible;
  } catch {
    return false;
  }
});

ipcMain.handle('open-dxt-file', async () => {
  const dxtContent = `{
      "name": "dingo-track-mcp",
        "description": "MCP server for Dingo Track integration with Claude Desktop",
  "version": "1.0.0",
  "type": "stdio",
  "command": "node",
  "args": ["${path.join(__dirname, 'mcp-server.js')}"],
  "capabilities": {
    "tools": true,
    "prompts": true
  }
}`;

  const result = await dialog.showSaveDialog({
          title: 'Save Dingo Track MCP Configuration',
          defaultPath: 'dingo-track-mcp.dxt',
    filters: [
      { name: 'Desktop Extension Files', extensions: ['dxt'] }
    ]
  });

  if (!result.canceled && result.filePath) {
    fs.writeFileSync(result.filePath, dxtContent);
    // Use MAS-compatible method to open file
    const openResult = await shell.openPath(result.filePath);
    if (openResult) {
      console.error('Failed to open .dxt file:', openResult);
      shell.showItemInFolder(result.filePath);
    }
  }
});

// Generate MCPB bundle for Claude Desktop
ipcMain.handle('generate-mcp-config', async () => {
  try {
    const AdmZip = require('adm-zip');

    const userDataPath = app.getPath('userData');
    const serverCode = await loadMcpServerBundle();

    // Create MCPB manifest according to spec
    const manifest = {
      manifest_version: "0.3",
      name: "dingo-track",
      version: "1.0.0",
      display_name: "Dingo Track",
      description: "Time tracking with Google Calendar integration. Control your timers and track time directly from Claude.",
      author: {
        name: "Every Time",
        url: "https://github.com/everytime/trak"
      },
      server: {
        type: "node",
        entry_point: "mcp-server.js",
        mcp_config: {
          command: "node",
          args: ["${__dirname}/mcp-server.js"],
          env: {
            DINGO_TRACK_USER_DATA_PATH: userDataPath,
            PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin'
          }
        }
      },
      tools: [
        { name: "list_timers", description: "List all configured timers" },
        { name: "add_timer", description: "Add a new timer with calendar association" },
        { name: "delete_timer", description: "Delete a timer by name" },
        { name: "get_active_timers", description: "Get currently running timers" },
        { name: "list_calendars", description: "List Google Calendars" },
        { name: "get_timer_status", description: "Get timer status and duration" },
        { name: "start_stop_timer", description: "Start or stop a timer by name" }
      ]
    };

    // Create zip file
    const zip = new AdmZip();

    // Add manifest.json to root
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'));

    // Add the MCP server to the root of the bundle
    zip.addFile('mcp-server.js', serverCode);

    let defaultDirectory: string;
    try {
      defaultDirectory = app.getPath('downloads');
    } catch {
      defaultDirectory = app.getPath('userData');
    }
    const defaultPath = path.join(defaultDirectory, 'dingo-track.mcpb');

    const parentWindow = settingsWindow && !settingsWindow.isDestroyed()
      ? settingsWindow
      : BrowserWindow.getFocusedWindow();

    parentWindow?.focus();

    const { canceled, filePath } = await dialog.showSaveDialog(parentWindow ?? undefined, {
      title: 'Save Claude Desktop Integration Bundle',
      defaultPath,
      filters: [{ name: 'Claude Bundles', extensions: ['mcpb'] }]
    });

    if (canceled || !filePath) {
      return { success: false, path: '' };
    }

    zip.writeZip(filePath);

    const openResult = await shell.openPath(filePath);
    if (openResult) {
      shell.showItemInFolder(filePath);
    }

    return { success: true, path: filePath };
  } catch (error) {
    console.error('Failed to generate MCPB:', error);
    throw error;
  }
});

// Data change notifications
ipcMain.on('notify-data-changed', () => {
  notifyAllWindows('data-changed');
});

ipcMain.on('notify-calendar-change', () => {
  notifyAllWindows('data-changed');
});
}

// App lifecycle
app.whenReady().then(async () => {
  try {
    // Set app name
    app.setName('Dingo Track');

    // Load native ASWebAuthenticationSession module (must be after app is ready)
    loadASWebAuthSession();

    // Initialize services first (must be after app is ready)
    await initializeServices();

    // Setup IPC handlers after services are ready
    setupIPCHandlers();

    // Configure as menu bar app on all platforms
    if (process.platform === 'darwin') {
      // Set macOS Dock icon and show Dock by default
      try {
        const icnsPath = path.join(__dirname, '../../assets/app-icon.icns');
        if (fs.existsSync(icnsPath)) {
          const iconImage = nativeImage.createFromPath(icnsPath);
          if (!iconImage.isEmpty()) {
            app.dock.setIcon(iconImage);
          }
        }
        prefs = new SimpleStore({ name: 'dingo-track-prefs' });
        if (prefs.get('showDock', false)) app.dock.show();
        else app.dock.hide();
      } catch (e) {
        console.warn('Failed to set/show Dock icon:', e);
      }
    }

    // Create application menu (dev builds only show OAuth method selector)
    const updateMenu = () => {
      if (process.platform === 'darwin') {
        const template: Electron.MenuItemConstructorOptions[] = [
          {
            label: app.getName(),
            submenu: [
              // Dev menu items (only in dev builds)
              ...(isDev ? [{
                label: 'OAuth Method (Dev)',
                submenu: [
                  {
                    label: 'Auto (exec("open"))',
                    type: 'radio',
                    checked: devOAuthMethod === null,
                    click: () => {
                      devOAuthMethod = null;
                      console.log('[Dev] OAuth method set to: Auto (exec("open"))');
                      updateMenu();
                    }
                  },
                  {
                    label: 'exec("open")',
                    type: 'radio',
                    checked: devOAuthMethod === 'execOpen',
                    click: () => {
                      devOAuthMethod = 'execOpen';
                      console.log('[Dev] OAuth method set to: exec("open")');
                      updateMenu();
                    }
                  },
                  {
                    label: 'Manual (Return URL)',
                    type: 'radio',
                    checked: devOAuthMethod === 'manual',
                    click: () => {
                      devOAuthMethod = 'manual';
                      console.log('[Dev] OAuth method set to: Manual');
                      updateMenu();
                    }
                  }
                ]
              }, { type: 'separator' }] : []),
              {
                label: 'About ' + app.getName(),
                role: 'about'
              },
              { type: 'separator' },
              {
                label: 'Quit ' + app.getName(),
                accelerator: 'Command+Q',
                click: () => {
                  app.quit();
                }
              }
            ]
          }
        ];
        
        const menu = Menu.buildFromTemplate(template);
        Menu.setApplicationMenu(menu);
      } else {
        // On non-macOS, remove the menu
        Menu.setApplicationMenu(null);
      }
    };
    
    updateMenu();

    createTray();
    startFocusClock();
    // Nothing to see in the menu bar yet: open under the icon so a new user finds it.
    if (!googleCalendarService.isAuthenticated()) setTimeout(() => showMainWindow(), 500);
  } catch (error) {
    console.error('Failed to initialize app:', error);
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Show error dialog to user
    dialog.showErrorBox(
      'App Initialization Error',
      `Dingo Track failed to start properly.\n\nError: ${errorMessage}\n\nThe app will now close.`
    );

    // Exit the app
    app.quit();
    process.exit(1);
  }
}).catch((error) => {
  console.error('App failed to become ready:', error);
  
  // Show error dialog to user  
  dialog.showErrorBox(
    'Startup Error', 
    `Dingo Track failed to start.\n\nError: ${error.message}\n\nPlease reinstall the application.`
  );
  
  // Exit the app
  app.quit();
  process.exit(1);
});

app.on('window-all-closed', () => {
  // Prevent app from quitting - we're a menu bar app
});

app.on('before-quit', () => {
  // Clean up services
  cleanupServices();

  // Clean up storage watcher
  if (storageWatcher) {
    storageWatcher.close();
    storageWatcher = null;
  }

  // Clean up MCP polling
  if (mcpPollInterval) {
    clearInterval(mcpPollInterval);
    mcpPollInterval = null;
  }

  if (focusInterval) {
    clearInterval(focusInterval);
    focusInterval = null;
  }

  // Clean up tray
  if (tray && !tray.isDestroyed()) {
    if (tray.clickTimeout) {
      clearTimeout(tray.clickTimeout);
    }
    tray.destroy();
    tray = null;
  }
});

// Security
app.on('web-contents-created', (event, contents) => {
  contents.on('will-navigate', (event, navigationUrl) => {
    const parsedUrl = new URL(navigationUrl);
    
    if (parsedUrl.origin !== 'file://') {
      event.preventDefault();
    }
  });
});