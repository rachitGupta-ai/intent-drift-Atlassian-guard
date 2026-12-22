/**
 * The installation's identity (task 29.1 gaps 1 and 3).
 *
 * Two values with teeth: the environment gates the STUB coverage provider, and the installation id
 * names the daily call-cap bucket. Every failure has to read as the strict answer, because the one
 * mistake that matters here is a runtime that could not be reached unlocking a fixture provider.
 */

import { describe, expect, it } from 'vitest';

import { KVS_KEY_PATTERN } from '../storage/kvsRepository';
import {
  MAX_INSTALLATION_ID_CHARS,
  UNRESOLVED_INSTALLATION_ID,
  environmentOf,
  installationIdOf,
  readAppRuntimeIdentity,
} from './appContext';

describe('environmentOf', () => {
  it('maps Forge environment types onto the app environments', () => {
    expect(environmentOf('DEVELOPMENT')).toBe('development');
    expect(environmentOf('STAGING')).toBe('staging');
    expect(environmentOf('PRODUCTION')).toBe('production');
  });

  it('accepts a value that has already been normalized', () => {
    expect(environmentOf('development')).toBe('development');
    expect(environmentOf(' staging ')).toBe('staging');
  });

  it('reads anything unrecognized as production', () => {
    // The strict reading: production is the one environment where STUB cannot be registered.
    expect(environmentOf(undefined)).toBe('production');
    expect(environmentOf('')).toBe('production');
    expect(environmentOf('preview')).toBe('production');
    expect(environmentOf(7)).toBe('production');
  });
});

describe('installationIdOf', () => {
  it('accepts an id that can be a bucket key segment', () => {
    expect(installationIdOf('a1b2c3d4')).toBe('a1b2c3d4');
    expect(installationIdOf(' a1b2c3d4 ')).toBe('a1b2c3d4');
  });

  it('rejects an id the ledgers could not key on', () => {
    expect(installationIdOf('')).toBeNull();
    expect(installationIdOf('   ')).toBeNull();
    expect(installationIdOf('a/b')).toBeNull();
    expect(installationIdOf('x'.repeat(MAX_INSTALLATION_ID_CHARS + 1))).toBeNull();
    expect(installationIdOf(undefined)).toBeNull();
  });
});

describe('readAppRuntimeIdentity', () => {
  it('reads the identity a Forge runtime reports', () => {
    const identity = readAppRuntimeIdentity(() => ({
      environmentType: 'DEVELOPMENT',
      installationAri: { installationId: 'abc123' },
      moduleKey: 'idg-mcp',
    }));

    expect(identity).toEqual({
      environment: 'development',
      installationId: 'abc123',
      moduleKey: 'idg-mcp',
      resolved: true,
    });
  });

  it('degrades to production and a shared bucket when the runtime is not there', () => {
    const identity = readAppRuntimeIdentity(() => {
      throw new Error('Forge runtime not found.');
    });

    expect(identity.environment).toBe('production');
    expect(identity.installationId).toBe(UNRESOLVED_INSTALLATION_ID);
    expect(identity.resolved).toBe(false);
    expect(identity.moduleKey).toBeNull();
  });

  it('reports an unusable installation id as unresolved rather than passing it on', () => {
    const identity = readAppRuntimeIdentity(() => ({
      environmentType: 'PRODUCTION',
      installationAri: { installationId: 'has spaces/and-slashes' },
    }));

    expect(identity.installationId).toBe(UNRESOLVED_INSTALLATION_ID);
    expect(identity.resolved).toBe(false);
  });

  it('always yields an installation id that is a legal key segment', () => {
    for (const reported of [undefined, '', '  ', 'a/b', 'ok-123']) {
      const identity = readAppRuntimeIdentity(() => ({
        installationAri: { installationId: reported },
      }));

      expect(identity.installationId).toMatch(KVS_KEY_PATTERN);
    }
  });
});
