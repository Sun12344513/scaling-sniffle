import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function waitForServer(url: string, timeoutMs = 25000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) {
          resolve();
          return;
        }
      } catch {
        // retry
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Wrangler worker failed to respond at ${url} within ${timeoutMs}ms`));
        return;
      }
      setTimeout(check, 250);
    };
    void check();
  });
}

function spawnWranglerWorker(persistDir: string, port: number): { child: ChildProcess; logs: string[] } {
  const wranglerBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'wrangler');
  const logs: string[] = [];
  const child = spawn(
    wranglerBin,
    [
      'dev',
      '--local',
      '--port',
      String(port),
      '--ip',
      '127.0.0.1',
      '--persist-to',
      persistDir,
      '--show-interactive-dev-session=false',
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        FORCE_COLOR: '0',
      },
      stdio: 'pipe',
    }
  );
  child.stderr?.on('data', (chunk) => logs.push(String(chunk)));
  child.stdout?.on('data', (chunk) => logs.push(String(chunk)));
  return { child, logs };
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

test('API keys, users, conversations, and D1 verified backups persist across real Wrangler Worker restarts', async () => {
  const distIndex = path.resolve(process.cwd(), 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) {
    execFileSync('npx', ['vite', 'build'], { cwd: process.cwd(), stdio: 'pipe' });
  }

  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moonpro_wrangler_persist_'));
  const port = 3492;
  const baseUrl = `http://127.0.0.1:${port}`;

  execFileSync(
    path.resolve(process.cwd(), 'node_modules', '.bin', 'wrangler'),
    ['d1', 'migrations', 'apply', 'moonpro-db', '--local', '--persist-to', persistDir],
    { cwd: process.cwd(), stdio: 'pipe' }
  );

  const p1 = spawnWranglerWorker(persistDir, port);
  try {
    try {
      await waitForServer(`${baseUrl}/api/v1/health`);
    } catch (err) {
      throw new Error(`${(err as Error).message}\nWrangler #1 logs:\n${p1.logs.join('')}`);
    }

    // 1. Setup admin, create API key, create conversation, and trigger verified D1 backup
    const setupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MoonPro' },
      body: JSON.stringify({
        email: 'persist@moonstudio.local',
        username: 'persistadmin',
        password: 'PersistPassword123!',
      }),
    });
    assert.equal(setupRes.status, 201);
    const setupData = (await setupRes.json()) as { sessionToken: string };
    const token = setupData.sessionToken;

    const createKeyRes = await fetch(`${baseUrl}/api/settings/api-keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'MoonPro',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: 'Persistent Restart Key' }),
    });
    assert.equal(createKeyRes.status, 201);
    const keyPayload = (await createKeyRes.json()) as {
      apiKey: { id: string; rawKey: string };
      quota: { used: number };
    };
    assert.equal(keyPayload.quota.used, 1);

    const convCreateRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'MoonPro',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ title: 'Wrangler Restart Conversation' }),
    });
    assert.equal(convCreateRes.status, 201);

    const backupRes = await fetch(`${baseUrl}/api/admin/backups`, {
      method: 'POST',
      headers: {
        'X-Requested-With': 'MoonPro',
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(backupRes.status, 201);
    const backupData = (await backupRes.json()) as {
      backup: { fileName: string; verified: boolean; sizeBytes: number };
    };
    assert.equal(backupData.backup.verified, true);
    assert.ok(backupData.backup.sizeBytes > 0);
    assert.ok(backupData.backup.fileName.endsWith('.json'));

    // 2. Kill Wrangler Worker process completely
    await stopChild(p1.child);

    // 3. Respawn fresh Wrangler Worker process against the same --persist-to directory
    const p2 = spawnWranglerWorker(persistDir, port);
    try {
      try {
        await waitForServer(`${baseUrl}/api/v1/health`);
      } catch (err) {
        throw new Error(`${(err as Error).message}\nWrangler #2 logs:\n${p2.logs.join('')}`);
      }

      // API key and conversation must immediately persist across Worker restart
      const v1Res = await fetch(`${baseUrl}/api/v1/conversations`, {
        headers: { Authorization: `Bearer ${keyPayload.apiKey.rawKey}` },
      });
      assert.equal(v1Res.status, 200);
      const v1Data = (await v1Res.json()) as { conversations: Array<{ title: string }> };
      assert.ok(v1Data.conversations.some((c) => c.title === 'Wrangler Restart Conversation'));

      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MoonPro' },
        body: JSON.stringify({
          identifier: 'persist@moonstudio.local',
          password: 'PersistPassword123!',
        }),
      });
      assert.equal(loginRes.status, 200);
      const loginData = (await loginRes.json()) as { sessionToken: string };

      const listRes = await fetch(`${baseUrl}/api/settings/api-keys`, {
        headers: { Authorization: `Bearer ${loginData.sessionToken}` },
      });
      assert.equal(listRes.status, 200);
      const listData = (await listRes.json()) as {
        apiKeys: Array<{ id: string; status: string }>;
        quota: { used: number };
      };
      assert.equal(listData.quota.used, 1);
      assert.equal(listData.apiKeys[0]?.id, keyPayload.apiKey.id);
      assert.equal(listData.apiKeys[0]?.status, 'active');

      // Verified D1 backup must also persist in admin overview
      const overviewRes = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { Authorization: `Bearer ${loginData.sessionToken}` },
      });
      assert.equal(overviewRes.status, 200);
      const overviewData = (await overviewRes.json()) as {
        backups: Array<{ fileName: string; verified: boolean }>;
      };
      assert.ok(overviewData.backups.some((b) => b.fileName === backupData.backup.fileName && b.verified));

      // Revoke and verify immediate rejection
      const revRes = await fetch(`${baseUrl}/api/settings/api-keys/${keyPayload.apiKey.id}/revoke`, {
        method: 'POST',
        headers: {
          'X-Requested-With': 'MoonPro',
          Authorization: `Bearer ${loginData.sessionToken}`,
        },
      });
      assert.equal(revRes.status, 200);

      const rejectedV1 = await fetch(`${baseUrl}/api/v1/conversations`, {
        headers: { Authorization: `Bearer ${keyPayload.apiKey.rawKey}` },
      });
      assert.equal(rejectedV1.status, 401);
    } finally {
      await stopChild(p2.child);
    }
  } finally {
    await stopChild(p1.child);
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
});
