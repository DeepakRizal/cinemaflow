import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertAbpFilterListToDnr } from './abp-converter.js';
import { BUNDLED_EASYLIST_ADS_TEXT, BUNDLED_EASYPRIVACY_TEXT } from './default-lists.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const outputDir = path.join(repoRoot, 'apps', 'extension', 'public', 'rulesets');

fs.mkdirSync(outputDir, { recursive: true });

const adsConverted = convertAbpFilterListToDnr(BUNDLED_EASYLIST_ADS_TEXT, {
  startId: 1,
  maxRules: 25000,
  categoryPriorityOffset: 0,
});

const privacyConverted = convertAbpFilterListToDnr(BUNDLED_EASYPRIVACY_TEXT, {
  startId: 1,
  maxRules: 25000,
  categoryPriorityOffset: 0,
});

fs.writeFileSync(
  path.join(outputDir, 'ads.json'),
  JSON.stringify(adsConverted.rules, null, 2) + '\n',
  'utf8'
);

fs.writeFileSync(
  path.join(outputDir, 'privacy.json'),
  JSON.stringify(privacyConverted.rules, null, 2) + '\n',
  'utf8'
);

console.info(
  `[build-default-rulesets] Generated ads.json (${adsConverted.rules.length} rules) and privacy.json (${privacyConverted.rules.length} rules) in ${outputDir}`
);

