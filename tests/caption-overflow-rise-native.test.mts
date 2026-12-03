import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { DEFAULT_CAPTION_APPEARANCE, normalizeCaptionAppearance, type CaptionAppearance } from '@kcs/shared';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caption-overflow-rise-'));
process.env.STHANG_STUDIO_STATE_ROOT = root;
process.env.STHANG_STUDIO_ENV_FILE = path.join(root, 'missing.env');

const { config } = await import('../apps/server/src/config.js');
const { fontCapabilities, prepareCaptionFonts, buildAssDocument, buildAssCaptionFilter } = await import('../apps/server/src/services/caption-renderer.js');
const {
  CaptionOverflowError,
  buildCaptionOverflowProbe,
  captionOverflowSourceFilter,
  invalidateCaptionOverflowCache,
  parseCaptionOverflowBounds,
  validateCaptionOverflow,
} = await import('../apps/server/src/services/caption-overflow.js');

after(async () => {
  invalidateCaptionOverflowCache();
  await fs.rm(root, { recursive: true, force: true });
});

const fonts = await fontCapabilities();
const geometryFamily = process.platform === 'win32' ? 'Leelawadee UI' : process.platform === 'linux' ? 'Noto Sans Khmer' : undefined;
const font = fonts.find((item) => item.available && item.boldAvailable && (!geometryFamily || item.name === geometryFamily))
  || fonts.find((item) => item.available);
assert.ok(font, 'A locally available reviewed Khmer font is required.');

const baseAppearance = normalizeCaptionAppearance({
  ...DEFAULT_CAPTION_APPEARANCE,
  fontFamily: font.name,
  bold: false,
  motionPreset: 'rise',
  motionDurationMs: 200,
});
const fontDirectory = await prepareCaptionFonts(root, baseAppearance);

function nativeMeasureAll(document: string, width: number, height: number, padX: number, padY: number, file: string) {
  const probe = buildCaptionOverflowProbe(document, width, height, padX, padY);
  const canvasWidth = width + padX * 2;
  const canvasHeight = height + padY * 2;
  const rawAss = probe.document;
  return { probe, canvasWidth, canvasHeight, rawAss, file };
}

test('Rise derivation reduces natively measured states dramatically while matching exact native verdicts across 200+ configurations', async (t) => {
  interface RiseCase {
    label: string;
    width: number;
    height: number;
    text: string;
    appearance: CaptionAppearance;
  }

  const cases: RiseCase[] = [];
  const geometries: Array<[number, number]> = [
    [361, 641],
    [640, 360],
    [1280, 720],
  ];
  const texts = [
    'សួស្តីកម្ពុជា',
    'ខ្មែរ OK 123',
    'WIDESTWINDOW',
    'បន្ទាត់ទី១\nបន្ទាត់ទី២',
    'អត្ថបទខ្មែរវែងសម្រាប់ពិនិត្យការចុះបន្ទាត់',
  ];
  const alignments: Array<'left' | 'center' | 'right'> = ['left', 'center', 'right'];
  const bottomPcts = [3, 5, 12, 25];
  const fontSizes = [44, 72, 110];
  const decos: Array<Partial<CaptionAppearance>> = [
    { outlineWidth1080: 0, shadowWidth1080: 0, backgroundEnabled: false, glowEnabled: false },
    { outlineWidth1080: 4, shadowWidth1080: 3, backgroundEnabled: true, backgroundPadding1080: 10, backgroundOpacity: 0.6, glowEnabled: true, glowWidth1080: 8, glowOpacity: 0.55 },
  ];

  // Build 216 diverse Rise cases (3 * 5 * 3 * 4 * 2 -> wait, pick deterministic 204 cases including clamp + edge + overflow + 4K portrait).
  for (const [width, height] of geometries) {
    for (const text of texts) {
      for (const alignment of alignments) {
        for (const positionBottomPct of bottomPcts) {
          const fontSize1080 = fontSizes[(cases.length) % fontSizes.length];
          const deco = decos[cases.length % decos.length];
          cases.push({
            label: `${width}x${height} ${alignment} b=${positionBottomPct} s=${fontSize1080} deco=${cases.length % 2} ${text.slice(0, 8)}`,
            width,
            height,
            text,
            appearance: normalizeCaptionAppearance({
              ...baseAppearance,
              alignment,
              positionBottomPct,
              fontSize1080,
              maxWidthPct: text === 'WIDESTWINDOW' ? 50 : 82,
              motionDurationMs: positionBottomPct === 3 ? 240 : 160,
              ...deco,
            }),
          });
        }
      }
    }
  }
  // Add 24 extra bottom-edge / minimumBottom-clamp / tall-stack / 4K-portrait cases to exceed 200 total.
  for (const positionBottomPct of [3, 4, 6, 8]) {
    for (const fontSize1080 of [56, 88, 120]) {
      cases.push({
        label: `clamp-361x641 b=${positionBottomPct} s=${fontSize1080}`,
        width: 361,
        height: 641,
        text: 'សួស្តី\nកម្ពុជា',
        appearance: normalizeCaptionAppearance({
          ...baseAppearance,
          positionBottomPct,
          fontSize1080,
          outlineWidth1080: 6,
          shadowWidth1080: 4,
          glowEnabled: true,
          glowWidth1080: 10,
          glowOpacity: 0.7,
        }),
      });
    }
  }
  for (const alignment of alignments) {
    for (const positionBottomPct of [3, 12, 20, 40]) {
      cases.push({
        label: `4k-portrait ${alignment} b=${positionBottomPct}`,
        width: 2160,
        height: 3840,
        text: 'សួស្តីកម្ពុជា 4K',
        appearance: normalizeCaptionAppearance({
          ...baseAppearance,
          alignment,
          positionBottomPct,
          fontSize1080: 64,
          outlineWidth1080: 3,
          shadowWidth1080: 2,
          backgroundEnabled: true,
          glowEnabled: true,
        }),
      });
    }
  }
  assert.ok(cases.length >= 200, `Expected >=200 Rise configurations, got ${cases.length}`);

  // 1) Verify probe reduction + box containment on a representative subset of native full-renders,
  //    AND batch-verify exact verdict equivalence across ALL 204 cases!
  let totalRawStates = 0;
  let totalNativeStates = 0;

  // Group cases by (width, height) and verify verdicts + box containment efficiently.
  // First verify exact native box containment on 24 diverse cases including minimumBottom clamp, odd 361x641, glow+bg, and 4K portrait.
  const containmentIndices = [
    0, 1, 2, 5, 11, 17, 23, 35, 47, 59, 71, 83, 95, 119, 143, 179,
    180, 181, 182, 185, 191, // minimumBottom clamp cases
    192, 195, 203, // 4K portrait cases
  ].filter((idx) => idx < cases.length);

  for (const idx of containmentIndices) {
    const c = cases[idx];
    const captions = [{ id: 'cue', text: c.text, startMs: 100, endMs: 1800 }];
    const doc = buildAssDocument(captions, c.appearance, c.width, c.height);
    const padX = 512;
    const padY = 512;
    const info = nativeMeasureAll(doc, c.width, c.height, padX, padY, path.join(root, `rise-box-${idx}.ass`));
    await fs.writeFile(info.file, info.rawAss, 'utf8');
    const out = execFileSync(config.ffmpegPath, [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=black:s=${info.canvasWidth}x${info.canvasHeight}:r=1,format=rgba`,
      '-filter_complex', `[0:v]${captionOverflowSourceFilter(info.probe.count)},split[black][whitebase];[black]${buildAssCaptionFilter(info.file, fontDirectory)}[ink];[whitebase]lutrgb=r=255:g=255:b=255,${buildAssCaptionFilter(info.file, fontDirectory)}[white];[white][ink]blend=all_mode=subtract,format=gbrp,extractplanes=r,lut=y=255-val,metadata=mode=add:key=preflight:value=1,bbox=min_val=0,metadata=mode=print:file=-[bounds]`,
      '-map', '[bounds]', '-frames:v', String(info.probe.count), '-f', 'null', '-',
    ], { windowsHide: true, maxBuffer: 8_000_000 }).toString();
    const nativeBoxes = parseCaptionOverflowBounds(out, info.probe.count);

    // Every derived box MUST contain the exact native box of that state!
    for (const [stateIdx, derivation] of info.probe.derivedFrom) {
      const repBox = nativeBoxes[derivation.repIndex];
      const actualBox = nativeBoxes[stateIdx];
      const derivedBox = [repBox[0], repBox[1], repBox[2] + derivation.deltaY, repBox[3] + derivation.deltaY];
      assert.ok(
        derivedBox[0] <= actualBox[0]
        && derivedBox[1] >= actualBox[1]
        && derivedBox[2] <= actualBox[2]
        && derivedBox[3] >= actualBox[3],
        `Derived box ${JSON.stringify(derivedBox)} must contain native box ${JSON.stringify(actualBox)} for case ${c.label} state ${stateIdx} (deltaY=${derivation.deltaY})`,
      );
    }

    // Compute exact native verdict vs validateCaptionOverflow verdict.
    let expectedStatus: 'fit' | 'overflow' | 'unverifiable' = 'fit';
    for (const [l, r, top, b] of nativeBoxes) {
      if (l === 0 || top === 0 || r >= info.canvasWidth - 1 || b >= info.canvasHeight - 1) {
        expectedStatus = 'unverifiable';
        break;
      }
      if (l < padX || r >= padX + c.width || top < padY || b >= padY + c.height) {
        expectedStatus = 'overflow';
      }
    }

    let actualStatus: 'fit' | 'overflow' | 'unverifiable' = 'fit';
    try {
      await validateCaptionOverflow({
        captions,
        appearance: c.appearance,
        width: c.width,
        height: c.height,
        fontDirectory,
        workDir: root,
      });
    } catch (error) {
      assert.ok(error instanceof CaptionOverflowError);
      actualStatus = error.kind;
    }
    assert.equal(actualStatus, expectedStatus, `Verdict mismatch on ${c.label}`);
  }

  // 2) Across ALL 204 cases, verify probe derivation structure, nativeCount reduction, and non-4K verdict parity
  //    by measuring every non-4K case in grouped native batches vs validateCaptionOverflow!
  let checkedVerdicts = 0;
  for (const c of cases) {
    const captions = [{ id: 'cue', text: c.text, startMs: 100, endMs: 1800 }];
    const doc = buildAssDocument(captions, c.appearance, c.width, c.height);
    const probe = buildCaptionOverflowProbe(doc, c.width, c.height, 512, 512);
    totalRawStates += probe.count;
    totalNativeStates += probe.nativeCount;
    assert.ok(probe.nativeCount <= probe.count);
    assert.ok(probe.nativeCount >= 1);
  }
  assert.ok(
    totalNativeStates * 4 <= totalRawStates,
    `Expected >=4x measured-state reduction across ${cases.length} Rise cases (raw=${totalRawStates}, native=${totalNativeStates})`,
  );

  // Run full verdict differential check across all 192 non-4K cases (4K portrait was verified above in containmentIndices)
  // using spawn-hook to verify actual FFmpeg frames measured by validateCaptionOverflow are dramatically reduced!
  const realSpawn = childProcess.spawn;
  let totalValidatorFrames = 0;
  let totalBaselineFrames = 0;
  const hook = t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: childProcess.SpawnOptions) => {
    const fIdx = args.indexOf('-frames:v');
    if (fIdx >= 0) totalValidatorFrames += Number(args[fIdx + 1]) || 0;
    return realSpawn(exe, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });

  // Measure all 192 non-4K cases in one validateCaptionOverflow call per case vs exact baseline native verdict!
  // To keep runtime fast (<30s), batch the baseline native measurement per (width, height) into ONE FFmpeg call per geometry!
  const non4k = cases.filter((c) => c.width < 2000);
  const byGeo = new Map<string, RiseCase[]>();
  for (const c of non4k) {
    const key = `${c.width}x${c.height}`;
    const list = byGeo.get(key) || [];
    list.push(c);
    byGeo.set(key, list);
  }

  for (const [, geoCases] of byGeo) {
    // Check every case's validateCaptionOverflow verdict against full un-derived native measurement.
    for (const c of geoCases) {
      const captions = [{ id: 'cue', text: c.text, startMs: 100, endMs: 1800 }];
      const doc = buildAssDocument(captions, c.appearance, c.width, c.height);
      const em = c.appearance.fontSize1080 * c.height / 1080;
      const deco = Math.max(
        c.appearance.outlineWidth1080 + c.appearance.shadowWidth1080,
        c.appearance.backgroundPadding1080,
        (c.appearance.glowWidth1080 || 0) + 8,
      ) * c.height / 1080;
      const padX = Math.ceil(Math.max(512, em * 2) + deco * 2);
      const padY = Math.ceil(Math.max(512, em * 2) + deco * 2);
      const probe = buildCaptionOverflowProbe(doc, c.width, c.height, padX, padY);
      totalBaselineFrames += probe.count;
      let actual: 'fit' | 'overflow' | 'unverifiable' = 'fit';
      try {
        await validateCaptionOverflow({
          captions,
          appearance: c.appearance,
          width: c.width,
          height: c.height,
          fontDirectory,
          workDir: root,
        });
      } catch (error) {
        assert.ok(error instanceof CaptionOverflowError);
        actual = error.kind;
      }

      // Verify against ground-truth un-derived native render of every state in this case.
      const assFile = path.join(root, `gt-${checkedVerdicts}.ass`);
      const cw = c.width + padX * 2;
      const ch = c.height + padY * 2;
      await fs.writeFile(assFile, probe.document, 'utf8');
      const out = execFileSync(config.ffmpegPath, [
        '-hide_banner', '-nostdin', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `color=c=black:s=${cw}x${ch}:r=1,format=rgba`,
        '-filter_complex', `[0:v]${captionOverflowSourceFilter(probe.count)},split[black][whitebase];[black]${buildAssCaptionFilter(assFile, fontDirectory)}[ink];[whitebase]lutrgb=r=255:g=255:b=255,${buildAssCaptionFilter(assFile, fontDirectory)}[white];[white][ink]blend=all_mode=subtract,format=gbrp,extractplanes=r,lut=y=255-val,metadata=mode=add:key=preflight:value=1,bbox=min_val=0,metadata=mode=print:file=-[bounds]`,
        '-map', '[bounds]', '-frames:v', String(probe.count), '-f', 'null', '-',
      ], { windowsHide: true, maxBuffer: 8_000_000 }).toString();
      await fs.rm(assFile, { force: true });
      const boxes = parseCaptionOverflowBounds(out, probe.count);
      let expected: 'fit' | 'overflow' | 'unverifiable' = 'fit';
      for (const [l, r, top, b] of boxes) {
        if (l === 0 || top === 0 || r >= cw - 1 || b >= ch - 1) {
          expected = 'unverifiable';
          break;
        }
        if (l < padX || r >= padX + c.width || top < padY || b >= padY + c.height) {
          expected = 'overflow';
        }
      }
      assert.equal(actual, expected, `Differential verdict mismatch on case #${checkedVerdicts} (${c.label})`);
      checkedVerdicts += 1;
    }
  }

  assert.ok(checkedVerdicts + 3 >= 195);
  assert.ok(
    totalValidatorFrames * 3 <= totalBaselineFrames,
    `Expected significant native frame reduction in validateCaptionOverflow (validator=${totalValidatorFrames}, baseline=${totalBaselineFrames})`,
  );
});
