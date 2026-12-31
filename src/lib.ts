// Library entry (§ WP-F1 item 2). The mutex, the confirm-token store and the
// value memory (r24c: values bound in any call stay redacted in later calls) are
// module-level on purpose: the MCP server builds one wingman instance per
// tools/call, and the busy lock, the tokens and the memory must persist across
// those calls.

import { ConfigError } from './contract/errors.js';
import { wingmanHome } from './contract/home.js';
import { handoffOf, loadConfig, resolveKey } from './core/config.js';
import { loadPlugin } from './core/plugin.js';
import { writeLog } from './core/log.js';
import { createMutex } from './core/mutex.js';
import { ConfirmTokenStore } from './core/tokens.js';
import { ValueMemory } from './core/withhold.js';
import { createDefaultAsk } from './core/jev-client.js';
import { runDo, runCheck, runRead, runStep } from './core/loop.js';
import { runPage, type PageResult } from './core/page-tool.js';
import { resolveEndpoint } from './browser/acquire.js';
import { ensureChrome } from './browser/chrome.js';
import { BrowserSession } from './browser/session.js';
import { createDriver } from './adapters/index.js';
import type { Driver, JevAsk, WingmanConfig, WingmanPlugin, WingmanResult } from './contract/types.js';

export * from './contract/types.js';
export { createPlaywrightDriver } from './adapters/playwright.js';
export { createCdpDriver } from './adapters/cdp.js';

const mutex = createMutex();
const tokens = new ConfirmTokenStore();
const valueMemory = new ValueMemory();

export interface Wingman {
  do(input: unknown): Promise<WingmanResult>;
  check(input: unknown): Promise<WingmanResult>;
  step(input: unknown): Promise<WingmanResult>;
  /** The open page's content, for the calling agent. Uses no decision service. */
  read(input?: unknown): Promise<WingmanResult>;
  /** Tabs, dialogs, screenshots, dragging, a click at a position, the console. Uses no decision service. */
  page(input: unknown): Promise<PageResult>;
  config: WingmanConfig;
}

export async function createWingman(
  opts: { env?: NodeJS.ProcessEnv; driver?: 'playwright' | 'cdp' | Driver; ask?: JevAsk; session?: BrowserSession } = {},
): Promise<Wingman> {
  const env = opts.env ?? process.env;

  const loadedConfig = await loadConfig(env);
  if (!loadedConfig.ok) {
    throw new ConfigError(loadedConfig.error);
  }
  const config = loadedConfig.config;

  let plugin: WingmanPlugin | null = null;
  if (config.plugin) {
    const loadedPlugin = await loadPlugin(config.plugin);
    if (!loadedPlugin.ok) {
      throw new ConfigError(loadedPlugin.error);
    }
    plugin = loadedPlugin.plugin;
  }

  // Plugin hosts join the machine-local config, unioned per category (C6).
  if (plugin?.sensitiveHosts) {
    for (const [category, hosts] of Object.entries(plugin.sensitiveHosts)) {
      const merged = new Set(config.sensitive_hosts[category as keyof WingmanConfig['sensitive_hosts']] ?? []);
      for (const host of hosts ?? []) {
        merged.add(host);
      }
      config.sensitive_hosts[category as keyof WingmanConfig['sensitive_hosts']] = [...merged];
    }
  }

  const key = opts.ask === undefined ? resolveKey(env, config.secrets_file).key : undefined;
  const ask: JevAsk | null = opts.ask ?? plugin?.ask ?? (key ? createDefaultAsk({ apiKey: key }) : null);

  const driver = opts.driver;
  const driverFactory = (): Driver => {
    if (typeof driver === 'object' && driver !== null) {
      return driver;
    }
    return createDriver(driver ?? config.adapter);
  };

  const home = wingmanHome(env);
  const session = opts.session;
  const findBrowser = async (): Promise<string | null> => {
    const found = (await resolveEndpoint(env, config))?.endpoint;
    if (found) return found;
    // As the caller's only browser tool (a kept session, forced handoff),
    // wingman starts the shared browser itself, as with-browser does.
    if (!session || config.mode === 'off' || handoffOf(config).mode !== 'forced') return null;
    const started = await ensureChrome({
      port: config.port, profileDir: config.profile_dir, chromePath: config.chrome_path, home, window: config.window,
    });
    return started.ok ? started.endpoint : null;
  };
  const deps = {
    config,
    driverFactory,
    resolveEndpoint: findBrowser,
    ...(session ? { session } : {}),
    ask,
    ...(plugin?.lockCheck ? { lockCheck: plugin.lockCheck } : {}),
    ...(plugin?.takenTabs ? { takenTabs: plugin.takenTabs } : {}),
    ...(plugin?.turn ? { turn: plugin.turn } : {}),
    mutex,
    tokens,
    valueMemory,
    writeLog: (record: Parameters<typeof writeLog>[0]) => writeLog(record, { home, plugin }),
    logLabels: env.WINGMAN_LOG_LABELS === '1',
  };

  return {
    do: (input: unknown) => runDo(input, deps),
    check: (input: unknown) => runCheck(input, deps),
    step: (input: unknown) => runStep(input, deps),
    read: (input?: unknown) => runRead(input ?? {}, deps),
    page: async (input: unknown) => {
      const own = session ?? new BrowserSession();
      try {
        return await runPage(input, { ...deps, session: own, home });
      } finally {
        if (!session) await own.close();
      }
    },
    config,
  };
}
