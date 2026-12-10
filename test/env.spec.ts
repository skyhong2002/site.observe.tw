import { describe, expect, it } from 'vitest';
import { adoptLegacyEnv } from '../src/env.ts';

describe('legacy TRAFFIC_* settings', () => {
  it('copies each legacy value to its SITE_* name', () => {
    const env = adoptLegacyEnv({ TRAFFIC_RUN_BUDGET: '15', TRAFFIC_TOKEN_TAG: 't'.repeat(32), OTHER: 'x' });
    expect(env.SITE_RUN_BUDGET).toBe('15');
    expect(env.SITE_TOKEN_TAG).toBe('t'.repeat(32));
    expect(env.SITE_OTHER).toBeUndefined();
  });

  it('keeps a SITE_* value that is already set, even when empty', () => {
    const env = adoptLegacyEnv({ TRAFFIC_RUN_BUDGET: '15', SITE_RUN_BUDGET: '0', TRAFFIC_PORT: '1', SITE_PORT: '' });
    expect(env.SITE_RUN_BUDGET).toBe('0');
    expect(env.SITE_PORT).toBe('');
  });
});
