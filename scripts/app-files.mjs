// After the site builds: list every file under /_app/immutable so the Android app can store them all
// when "Update offline copy" runs (otherwise it only stores files it has already used, and a screen it
// hasn't opened yet, such as the solver, would not work offline). Written as /app-files.json.
import { readdirSync, statSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
let done = 0;
for (const root of ['.vercel/output/static', '.svelte-kit/output/client']) {
	if (!existsSync(join(root, '_app/immutable'))) continue;
	const files = walk(join(root, '_app/immutable')).map((f) => '/' + relative(root, f)).sort();
	const version = existsSync(join(root, '_app/version.json')) ? JSON.parse(readFileSync(join(root, '_app/version.json'), 'utf8')).version : null;
	writeFileSync(join(root, 'app-files.json'), JSON.stringify({ version, files, other: [...readdirSync('static/fonts').map((f) => '/fonts/' + f), '/logo@2x.png', '/logo@3x.png', '/favicon.ico?v=2', '/favicon-96.png?v=2', '/site.webmanifest?v=2'] }));
	console.log(`app-files.json: ${files.length} files in ${root}`);
	done++;
}
if (!done) { console.error('app-files: no build output found'); process.exit(1); }
