import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getPlatformProxy } from 'wrangler';
import { ensureDatabaseSchema } from '../backend/database/db.ts';
import { getStorageBucket, runWithWorkerContext } from '../backend/runtime/context.ts';
import {
  hashPassword,
  resolveSafePath,
  validatePublicWebUrl,
  verifyPassword,
} from '../backend/security/auth.ts';
import {
  AI_VERSION_REGISTRY,
  getRegistryEntryWithPrompt,
  validateSelectableAiVersion,
} from '../backend/services/aiVersionRegistry.ts';
import {
  DEFAULT_MODEL_FILENAME,
  DEFAULT_MODEL_SHA256,
  DEFAULT_MODEL_URL,
  resolveEffectiveModelSource,
} from '../backend/services/modelBootstrapService.ts';
import {
  getSystemPromptForAiVersion,
  loadSystemPrompt,
  registerCustomPromptOverride,
} from '../backend/services/promptService.ts';
import type { Env } from '../env.d.ts';
import {
  evaluateCalculation,
  evaluateDateCalculation,
  tryDetectAndCalculateFromPrompt,
} from '../services/calculator/index.ts';
import { analyzeDataset, runIsolatedPythonAnalysis } from '../services/data-analysis/index.ts';
import { compareDocuments } from '../services/document-processing/index.ts';
import {
  computeLocalLexicalVector,
  scoreTextSimilarity,
} from '../services/embedding-engine/index.ts';
import {
  buildGeneratedFilePreview,
  generateDownloadableFile,
  generateProjectBundle,
  type SupportedGenFormat,
} from '../services/file-generation/index.ts';
import { detectFileGenerationIntent } from '../services/file-generation/llmContentGenerator.ts';
import { checkTesseractHealth, extractTextWithOcr } from '../services/ocr/index.ts';
import { createThinkTagStripper } from '../services/text-engine/index.ts';
import {
  validateAndSanitizeOutput,
  validateHtmlSvgBlock,
  validatePythonCodeSyntax,
} from '../services/text-engine/outputValidator.ts';
import { analyzePromptFor101 } from '../services/text-engine/toolOrchestrator.ts';
import { searchPublicWebWithMeta, shouldUseWebSearch } from '../services/web-research/index.ts';

test('Web Crypto password hashing uses salt and verifies securely', async () => {
  const hash = await hashPassword('MoonStudioSecret!99');
  assert.ok(hash.includes(':'));
  assert.equal(await verifyPassword('MoonStudioSecret!99', hash), true);
  assert.equal(await verifyPassword('wrong-password', hash), false);
});

test('POSIX safe path confinement blocks escaping base prefix', () => {
  const valid = resolveSafePath('uploads', 'sub/file.txt');
  assert.equal(valid, 'uploads/sub/file.txt');
  assert.throws(() => resolveSafePath('uploads', '../../etc/passwd'), /PATH_TRAVERSAL_BLOCKED/);
  assert.throws(() => resolveSafePath('', '../secret/key'), /PATH_TRAVERSAL_BLOCKED/);
});

test('SSRF validator blocks localhost, private IPs, and non-HTTP schemes', async () => {
  await assert.rejects(() => validatePublicWebUrl('http://127.0.0.1:8080/health'), /BLOCKED_PRIVATE_IP/);
  await assert.rejects(() => validatePublicWebUrl('http://localhost:3000'), /BLOCKED_PRIVATE_HOST/);
  await assert.rejects(
    () => validatePublicWebUrl('http://169.254.169.254/latest/meta-data/'),
    /BLOCKED_PRIVATE_IP/
  );
  await assert.rejects(() => validatePublicWebUrl('file:///etc/passwd'), /UNSUPPORTED_URL_SCHEME/);
});

test('system prompt loader loads bundled MoonPro prompt and rejects empty or missing keys', () => {
  const loaded = loadSystemPrompt();
  assert.ok(loaded.content.includes('MoonPro'));
  assert.ok(loaded.content.includes('Moon Studio'));
  assert.equal(loaded.versionHash.length, 12);

  registerCustomPromptOverride('empty_prompt_test', '   ');
  assert.throws(() => loadSystemPrompt('empty_prompt_test'), /empty or invalid/);
  assert.throws(() => loadSystemPrompt('missing_moonpro_prompt_key'), /missing/);

  loadSystemPrompt();
});

test('model bootstrap source resolution falls back to default Qwen3-0.6B-Q8_0 when custom URL is empty', () => {
  const fallback = resolveEffectiveModelSource('');
  assert.equal(fallback.usingDefault, true);
  assert.equal(fallback.url, DEFAULT_MODEL_URL);
  assert.equal(fallback.fileName, DEFAULT_MODEL_FILENAME);
  assert.equal(fallback.expectedSha256, DEFAULT_MODEL_SHA256);

  const custom = resolveEffectiveModelSource('https://example.org/models/custom-model.gguf');
  assert.equal(custom.usingDefault, false);
  assert.equal(custom.fileName, 'custom-model.gguf');
  assert.equal(custom.expectedSha256, null);

  assert.throws(
    () => resolveEffectiveModelSource('ftp://example.org/model.gguf'),
    /http:\/\/ or https:\/\//
  );
  assert.throws(() => resolveEffectiveModelSource('not-a-valid-url'), /not a valid URL/);
});

test('data analysis computes column profiles, filtering, sorting, and chart series', () => {
  const rows = [
    { region: 'North', revenue: 120 },
    { region: 'South', revenue: 80 },
    { region: 'North', revenue: 180 },
    { region: '', revenue: '' },
  ];
  const result = analyzeDataset(rows, {
    cleanEmpty: false,
    sortBy: 'revenue',
    sortDir: 'desc',
    groupBy: 'region',
    valueColumn: 'revenue',
  });
  assert.equal(result.rowCount, 4);
  const revCol = result.columns.find((c) => c.name === 'revenue');
  assert.ok(revCol);
  assert.equal(revCol.min, 80);
  assert.equal(revCol.max, 180);
  assert.equal(revCol.median, 120);
  assert.ok(result.chartSeries && result.chartSeries.some((s) => s.label === 'North' && s.value === 300));
});

test('isolated Python sandbox blocks restricted modules and reports Workers CLI unavailability honestly', async () => {
  const res = await runIsolatedPythonAnalysis({
    datasetRows: [{ x: 10 }, { x: 20 }],
    script: 'print(sum(r["x"] for r in dataset))',
  });
  assert.equal(res.exitCode, 1);
  assert.match(res.stderr, /Cloudflare Workers isolate/i);

  await assert.rejects(
    () =>
      runIsolatedPythonAnalysis({
        datasetRows: [],
        script: 'import os\nprint(os.environ)',
      }),
    /SANDBOX_POLICY_VIOLATION/
  );
});

test('document comparison and local embedding similarity work deterministically', () => {
  const diff = compareDocuments(
    { name: 'a.txt', text: 'alpha\nbeta' },
    { name: 'b.txt', text: 'alpha\ngamma' }
  );
  assert.equal(diff.unchangedCount, 1);
  assert.deepEqual(diff.addedLines, ['gamma']);
  assert.deepEqual(diff.removedLines, ['beta']);

  const vec = computeLocalLexicalVector('typescript strict validation');
  const score = scoreTextSimilarity(
    'typescript validation',
    'typescript strict validation',
    JSON.stringify({ mode: 'local-lexical', vector: vec })
  );
  assert.ok(score > 0.5);
});

test('calculator evaluates arithmetic, percentages, scientific functions, unit conversions, and blocks arbitrary code', () => {
  assert.equal(evaluateCalculation('(12 + 8) * 3 / 2').result, 30);
  assert.equal(evaluateCalculation('15% of 240').result, 36);
  assert.equal(evaluateCalculation('200 + 10%').result, 220);
  assert.equal(evaluateCalculation('sqrt(144) + pow(2, 5)').result, 44);
  assert.equal(evaluateCalculation('100 C to F').formattedResult, '212 °F');
  assert.equal(evaluateCalculation('5 km to m').formattedResult, '5000 m');

  const promptMatch = tryDetectAndCalculateFromPrompt('What is 15% of 240?');
  assert.ok(promptMatch);
  assert.equal(promptMatch.result, 36);

  assert.equal(tryDetectAndCalculateFromPrompt('Tell me a story about the moon'), null);
  assert.throws(() => evaluateCalculation('process.exit(1)'), /Unsupported|Unknown identifier/);
  assert.throws(() => evaluateCalculation('10 / 0'), /Division by zero/);
});

test('OCR reports honest Workers unavailability and rejects unsupported extensions', async () => {
  const health = await checkTesseractHealth();
  assert.equal(health.available, false);
  assert.match(health.error || '', /Cloudflare Workers/i);

  await assert.rejects(() => extractTextWithOcr('bad.exe', 'eng'), /Unsupported image format/);
  await assert.rejects(() => extractTextWithOcr('sample.png', 'eng'), /OCR_NOT_INSTALLED/);
});

test('date calculator computes intervals, arithmetic, and weekdays deterministically', () => {
  const diff = evaluateDateCalculation('days between 2026-01-01 and 2026-01-31');
  assert.equal(diff.method, 'date_calculation');
  assert.equal(diff.result, 30);
  assert.ok(diff.formattedResult.includes('30 days'));

  const added = evaluateDateCalculation('2026-03-01 + 14 days');
  assert.ok(added.formattedResult.startsWith('2026-03-15'));

  const wk = tryDetectAndCalculateFromPrompt('what day of the week is 2026-07-04?');
  assert.ok(wk);
  assert.ok(wk.formattedResult.includes('Saturday'));
});

test('file generation stores and previews all 26 formats in D1, rejects broken Python syntax, and bundles ZIP projects', async () => {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moonpro_unit_wrangler_'));
  const proxy = await getPlatformProxy<Env>({ persist: { path: persistDir } });

  try {
    await runWithWorkerContext({ env: proxy.env, executionCtx: proxy.ctx }, async () => {
      const db = await ensureDatabaseSchema();
      const uid = `unit-test-user-${Date.now()}`;
      await db
        .prepare(
          `INSERT INTO users (id, email, username, display_name, password_hash, role) VALUES (?, ?, ?, 'U Test', 'h:s', 'user')`
        )
        .bind(uid, `${uid}@test.local`, uid)
        .run();

      const samples: Array<[SupportedGenFormat, string | Array<Record<string, unknown>>]> = [
        ['py', 'print("hello moonpro")\n'],
        ['js', 'console.log("hello");\n'],
        ['ts', 'export const x: number = 42;\n'],
        ['html', '<!DOCTYPE html><html><body><h1>MoonPro</h1></body></html>'],
        ['css', 'body { margin: 0; }'],
        ['java', 'class Main { public static void main(String[] a) {} }'],
        ['kt', 'fun main() { println("hi") }'],
        ['c', '#include <stdio.h>\nint main(){return 0;}'],
        ['cpp', '#include <iostream>\nint main(){return 0;}'],
        ['php', '<?php echo "MoonPro"; ?>'],
        ['sql', 'SELECT 1;'],
        ['sh', '#!/bin/sh\necho ok\n'],
        ['cmd', '@echo off\r\necho MoonPro\r\n'],
        ['bat', '@echo off\r\necho MoonPro\r\n'],
        ['json', '{"ok":true}'],
        ['xml', '<root><item>1</item></root>'],
        ['yaml', 'name: moonpro\n'],
        ['yml', 'name: moonpro\n'],
        ['txt', 'Hello MoonPro\n'],
        ['md', '# Heading\n- bullet\n'],
        ['pdf', '# PDF Title\n\n- Fact 1\n- Fact 2\n'],
        ['docx', '# DOCX Title\n\nParagraph text.\n'],
        ['rtf', 'RTF document line'],
        ['csv', 'a,b\n1,2\n'],
        ['xlsx', [{ Name: 'Alpha', Value: 10 }, { Name: 'Beta', Value: 20 }]],
        ['zip', 'Plain content inside zip'],
      ];

      const bucket = getStorageBucket();
      for (const [fmt, body] of samples) {
        const asset = await generateDownloadableFile({
          userId: uid,
          fileName: `unit-${fmt}`,
          format: fmt,
          content: body,
        });
        const row = (await db
          .prepare('SELECT * FROM generated_assets WHERE id = ?')
          .bind(asset.id)
          .first()) as {
          id: string;
          file_name: string;
          format: string;
          mime_type: string;
          size_bytes: number;
          storage_path: string;
          created_at: string;
        };
        assert.ok(row, `Expected ${fmt} row in D1`);
        const d1Obj = await bucket.head(row.storage_path);
        assert.ok(d1Obj, `Expected ${fmt} object to exist in D1`);
        assert.ok(row.size_bytes > 0);
        const preview = await buildGeneratedFilePreview(row);
        assert.ok(preview.previewKind);
      }

      // Multi-chunk (> 256 KB) binary round-trip in D1 object store
      const largeBytes = new Uint8Array(600 * 1024);
      for (let i = 0; i < largeBytes.length; i += 1) {
        largeBytes[i] = (i * 31) & 0xff;
      }
      await bucket.put('uploads/large-chunked-test.bin', largeBytes, {
        httpMetadata: { contentType: 'application/octet-stream' },
        customMetadata: { source: 'chunk-test' },
      });
      const chunkCountRow = await db
        .prepare('SELECT COUNT(*) as c FROM d1_object_chunks WHERE object_key = ?')
        .bind('uploads/large-chunked-test.bin')
        .first<{ c: number }>();
      assert.equal(Number(chunkCountRow?.c || 0), 3);
      const loadedLarge = await bucket.get('uploads/large-chunked-test.bin');
      assert.ok(loadedLarge);
      assert.equal(loadedLarge.size, largeBytes.byteLength);
      const readBack = new Uint8Array(await loadedLarge.arrayBuffer());
      assert.deepEqual(readBack, largeBytes);
      await bucket.delete('uploads/large-chunked-test.bin');
      assert.equal(await bucket.head('uploads/large-chunked-test.bin'), null);

      // Invalid Python syntax must fail validation
      await assert.rejects(
        () =>
          generateDownloadableFile({
            userId: uid,
            fileName: 'broken',
            format: 'py',
            content: 'def broken(:\n  pass\n',
          }),
        /syntax error/i
      );

      // Multi-file project bundle generates individual files + zip
      const bundle = await generateProjectBundle({
        userId: uid,
        projectName: 'sample-web',
        files: [
          {
            relativePath: 'index.html',
            format: 'html',
            content: '<!DOCTYPE html><html><body>Hi</body></html>',
          },
          { relativePath: 'style.css', format: 'css', content: 'body { color: #fff; }' },
          { relativePath: 'script.js', format: 'js', content: 'console.log(1);' },
          { relativePath: 'README.md', format: 'md', content: '# Web Project' },
        ],
      });
      assert.equal(bundle.files.length, 4);
      assert.equal(bundle.archive.format, 'zip');
      const archiveRow = (await db
        .prepare('SELECT * FROM generated_assets WHERE id = ?')
        .bind(bundle.archive.id)
        .first()) as {
        id: string;
        file_name: string;
        format: string;
        mime_type: string;
        size_bytes: number;
        storage_path: string;
        created_at: string;
      };
      const zipPreview = await buildGeneratedFilePreview(archiveRow);
      assert.equal(zipPreview.previewKind, 'archive');
      assert.ok(zipPreview.archiveEntries?.some((e) => e.path.endsWith('index.html')));
      assert.ok(zipPreview.archiveEntries?.some((e) => e.path.endsWith('README.md')));
    });
  } finally {
    await proxy.dispose();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
});

test('code-writing requests stay inline in chat while explicit file/project requests trigger file generation', () => {
  const inlineOnlyPrompts = [
    'Make Python code.',
    'Write a Python script for a calculator.',
    'Create a JavaScript snippet.',
    'Write HTML for a website.',
    'Write CMD commands.',
  ];
  for (const p of inlineOnlyPrompts) {
    assert.equal(
      detectFileGenerationIntent(p),
      null,
      `Expected "${p}" to stay inline code without file generation`
    );
  }

  const pyFile = detectFileGenerationIntent('Create a file named main.py.');
  assert.ok(pyFile);
  assert.equal(pyFile.kind, 'single');
  assert.equal(pyFile.format, 'py');
  assert.equal(pyFile.fileName, 'main.py');

  const dlPy = detectFileGenerationIntent('Give me a downloadable Python file.');
  assert.ok(dlPy);
  assert.equal(dlPy.kind, 'single');
  assert.equal(dlPy.format, 'py');

  const exportZip = detectFileGenerationIntent('Export this project as ZIP.');
  assert.ok(exportZip);
  assert.equal(exportZip.kind, 'project');
  assert.equal(exportZip.format, 'zip');

  const multiFile = detectFileGenerationIntent('Create a project containing multiple files.');
  assert.ok(multiFile);
  assert.equal(multiFile.kind, 'project');
  assert.equal(multiFile.format, 'zip');

  const pdfReport = detectFileGenerationIntent('Save this summary as PDF.');
  assert.ok(pdfReport);
  assert.equal(pdfReport.kind, 'single');
  assert.equal(pdfReport.format, 'pdf');

  const dual = detectFileGenerationIntent(
    'Show me the code in chat and give me a downloadable app.py file.'
  );
  assert.ok(dual);
  assert.equal(dual.kind, 'single');
  assert.equal(dual.format, 'py');
  assert.equal(dual.fileName, 'app.py');
  assert.equal(dual.wantsInlineCodeToo, true);
});

test('shouldUseWebSearch detects live/current queries accurately and skips self-contained code or math', () => {
  assert.equal(shouldUseWebSearch('What is the latest stable Python version?').needed, true);
  assert.equal(shouldUseWebSearch('Search the web for Bitcoin price USD').needed, true);
  assert.equal(shouldUseWebSearch("What is today's React news?").needed, true);
  assert.equal(shouldUseWebSearch('Make Python code.').needed, false);
  assert.equal(shouldUseWebSearch('What is 15% of 240?').needed, false);
  assert.equal(shouldUseWebSearch('Read https://example.com').needed, false);
});

test('createThinkTagStripper strips split <think> blocks cleanly without leaking reasoning tokens', () => {
  const stripper = createThinkTagStripper();
  const chunks = ['<th', 'ink>internal step 1\nstep 2</thi', 'nk>\n\nHello ', 'Moon', 'Pro!'];
  let visible = '';
  for (const ch of chunks) {
    visible += stripper.push(ch).visible;
  }
  visible += stripper.flush();
  assert.equal(visible, 'Hello MoonPro!');
  assert.equal(stripper.hadThinkBlock(), true);
});

test('public web search retrieves real results cleanly via DuckDuckGo Lite / Wikipedia without throwing on reachable network', async () => {
  const res = await searchPublicWebWithMeta('latest stable Python release python.org');
  if (!res.networkUnavailable) {
    assert.ok(res.hits.length > 0, 'Expected real search hits when internet is reachable');
    assert.ok(res.hits[0].url.startsWith('http'));
    assert.ok(res.providersUsed.length > 0);
  } else {
    assert.ok(typeof res.errorMessage === 'string' && res.errorMessage.length > 0);
  }
});

test('AI Version Registry contains all 34 entries in exact order with only 1.0.0 and 1.0.1 selectable', () => {
  assert.equal(AI_VERSION_REGISTRY.length, 34);
  const expectedIds = [
    'heading-moonpro',
    'moonpro-1.0.0', 'moonpro-1.0.1', 'moonpro-1.0.2', 'moonpro-1.0.3', 'moonpro-1.0.4',
    'moonpro-1.0.5', 'moonpro-1.0.6', 'moonpro-1.0.7', 'moonpro-1.0.8', 'moonpro-1.0.9', 'moonpro-1.1.0',
    'heading-moonpro-plus',
    'moonpro-1.1.1', 'moonpro-1.1.2', 'moonpro-1.1.3', 'moonpro-1.1.4', 'moonpro-1.1.5',
    'moonpro-1.1.6', 'moonpro-1.1.7', 'moonpro-1.1.8', 'moonpro-1.1.9', 'moonpro-1.2.0',
    'heading-moonpro-plusplus',
    'moonpro-1.2.1', 'moonpro-1.2.2', 'moonpro-1.2.3', 'moonpro-1.2.4', 'moonpro-1.2.5',
    'moonpro-1.2.6', 'moonpro-1.2.7', 'moonpro-1.2.8', 'moonpro-1.2.9', 'moonpro-1.3.0',
  ];
  assert.deepEqual(
    AI_VERSION_REGISTRY.map((e) => e.id),
    expectedIds
  );

  const selectable = AI_VERSION_REGISTRY.filter((e) => e.capabilities.selectable).map((e) => e.id);
  assert.deepEqual(selectable, ['moonpro-1.0.0', 'moonpro-1.0.1']);

  assert.equal(validateSelectableAiVersion('moonpro-1.0.0').valid, true);
  assert.equal(validateSelectableAiVersion('moonpro-1.0.1').valid, true);
  assert.equal(validateSelectableAiVersion('moonpro-1.0.2').valid, false);
  assert.equal(validateSelectableAiVersion('moonpro-1.1.5').valid, false);
  assert.equal(validateSelectableAiVersion('moonpro-1.3.0').valid, false);
  assert.equal(validateSelectableAiVersion('heading-moonpro').valid, false);
});

test('MoonPro 1.0.0 and MoonPro 1.0.1 load independent prompts and distinct configurations', () => {
  const p100 = loadSystemPrompt();
  const p101 = getSystemPromptForAiVersion('moonpro-1.0.1');
  assert.notEqual(p100.versionHash, p101.versionHash);
  assert.ok(p101.content.includes('MoonPro 1.0.1'));

  const e100 = getRegistryEntryWithPrompt('moonpro-1.0.0');
  const e101 = getRegistryEntryWithPrompt('moonpro-1.0.1');
  assert.equal(e100.system_prompt_id, 'default_1_0_0');
  assert.equal(e101.system_prompt_id, 'upgraded_1_0_1');
  assert.equal(e100.capabilities.output_validation, false);
  assert.equal(e101.capabilities.output_validation, true);
  assert.equal(e101.capabilities.mandatory_creative_research, true);
  assert.ok(e101.tool_permissions.length > e100.tool_permissions.length);
});

test('MoonPro 1.0.1 intent analyzer classifies HTML/SVG creative prompts, enables web search, and avoids file gen', () => {
  const prompt = 'Create a beautiful HTML fish illustration using SVG only. Do not use icons.';
  const analysis = analyzePromptFor101(prompt, {
    hasFileIntent: Boolean(detectFileGenerationIntent(prompt)),
  });
  assert.equal(analysis.taskCategory, 'creative_svg_html');
  assert.ok(analysis.restrictions.includes('svgOnly'));
  assert.ok(analysis.restrictions.includes('noIcons'));
  assert.ok(analysis.restrictions.includes('noEmoji'));
  assert.equal(analysis.needsWebSearch, true);
  assert.equal(detectFileGenerationIntent(prompt), null);
});

test('outputValidator verifies HTML/SVG structure, strips icons/emojis, and validates Python syntax', () => {
  const broken =
    'Here is the fish:\n```html\n<link rel="stylesheet" href="https://cdn.example/font-awesome.css" />\n<svg><circle cx="50" cy="50" r="20" /><text>🐟</text>\n```';
  const sanitized = validateAndSanitizeOutput(broken, {
    taskCategory: 'creative_svg_html',
    restrictions: ['svgOnly', 'noIcons', 'noEmoji'],
  });
  assert.equal(sanitized.report.repaired, true);
  assert.equal(sanitized.report.valid, true);
  assert.ok(!sanitized.content.includes('font-awesome'));
  assert.ok(!sanitized.content.includes('🐟'));
  assert.ok(sanitized.content.includes('</svg>'));
  assert.ok(sanitized.content.includes('</html>'));

  const missingShapes = validateHtmlSvgBlock('<svg viewBox="0 0 100 100"></svg>', {
    svgOnly: true,
    noIcons: true,
  });
  assert.ok(missingShapes.some((msg) => msg.includes('geometry primitives')));

  assert.equal(validatePythonCodeSyntax('x = 1 + 2\nprint(x)\n').length, 0);
  assert.ok(validatePythonCodeSyntax('def broken(:\n  pass\n').length > 0);
});
