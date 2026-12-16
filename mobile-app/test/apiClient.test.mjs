import test from 'node:test';
import assert from 'node:assert/strict';
import { apiRequest, BACKUP_API_URL } from '../src/services/apiClient.ts';

test('BACKUP_API_URL defaults to empty string so mobile app uses the same single backend as the website', () => {
  assert.equal(BACKUP_API_URL, '');
});

test('apiRequest fails over on 502 cloud gateway error to backup URL', async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (calls.length === 1) {
      return {
        ok: false,
        status: 502,
        headers: new Map([['content-type', 'text/plain']]),
        text: async () => 'Bad Gateway',
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ success: true, ok: 1 }),
    };
  };

  try {
    const res = await apiRequest('GET', '/api/health', {
      primaryUrlOverride: 'https://primary.test',
      backupUrlOverride: 'https://backup.test',
    });
    assert.deepEqual(res, { success: true, ok: 1 });
    assert.deepEqual(calls, [
      'https://primary.test/api/health',
      'https://backup.test/api/health',
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('apiRequest attaches bearer token and parses backend error payloads cleanly', async () => {
  const origFetch = globalThis.fetch;
  let capturedAuth = '';
  globalThis.fetch = async (_url, init) => {
    capturedAuth = init?.headers?.Authorization || '';
    return {
      ok: false,
      status: 403,
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({
        message: 'Session blocked',
        status: 'BLOCKED',
        blocked: true,
      }),
    };
  };

  try {
    await assert.rejects(
      () =>
        apiRequest('GET', '/api/exam/current-question', {
          token: 'jwt-123',
          primaryUrlOverride: 'https://primary.test',
          backupUrlOverride: '',
        }),
      (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.message, 'Session blocked');
        assert.equal(err.data?.blocked, true);
        return true;
      }
    );
    assert.equal(capturedAuth, 'Bearer jwt-123');
  } finally {
    globalThis.fetch = origFetch;
  }
});
