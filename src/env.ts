// The project was renamed from traffic.observe.tw to site.observe.tw, and its settings
// from SITE_* to SITE_*. Existing .env files keep working: each legacy SITE_* value
// is copied to its SITE_* name unless that name is already set. Entry points import this
// module first, so modules that read settings at load time see the new names.
export function adoptLegacyEnv(env: NodeJS.ProcessEnv = process.env) {
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith('SITE_')) continue;
    const name = `SITE_${key.slice('SITE_'.length)}`;
    if (env[name] === undefined) env[name] = value;
  }
  return env;
}

adoptLegacyEnv();
