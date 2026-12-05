import { execSync } from 'node:child_process';

const isRemote = process.argv.includes('--remote');
const targetFlag = isRemote ? '--remote' : '--local';

console.log(`Applying MoonPro D1 migrations (${targetFlag})...`);
execSync(`npx wrangler d1 migrations apply moonpro-db ${targetFlag}`, {
  stdio: 'inherit',
});
console.log('MoonPro Cloudflare D1 migrations complete.');
