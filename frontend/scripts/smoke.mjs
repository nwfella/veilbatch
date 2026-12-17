// Quick smoke: does the dev server boot the app with zero console errors and render the board?
import { launch } from './cdp.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:5173/?burner=1';
const cdp = await launch();
try {
  await cdp.navigate(url);
  await cdp.waitFor(`document.querySelector('#root')?.innerText?.length > 50`, 30000, 'root render');
  await new Promise((r) => setTimeout(r, 4000));
  const info = await cdp.json(`(() => ({ title: document.title, text: document.body.innerText.slice(0, 700), state: document.querySelector('[data-testid="state-big"]')?.innerText ?? null, countdown: document.querySelector('[data-testid="countdown"]')?.innerText ?? null, wallet: document.querySelector('.wallet')?.innerText ?? null }))()`);
  console.log(JSON.stringify(info, null, 1));
  console.log('exceptions:', cdp.errors);
  console.log('consoleErrors:', cdp.consoleErrors);
  console.log('consoleAll(last 12):', cdp.consoleAll.slice(-12));
  await cdp.screenshot('gate-out/smoke-board.png');
  console.log('shot: gate-out/smoke-board.png');
} catch (e) {
  console.error('SMOKE ERROR:', e.message);
  console.error('exceptions:', cdp.errors);
  console.error('consoleErrors:', cdp.consoleErrors);
  console.error('consoleAll:', cdp.consoleAll.slice(-20));
  process.exitCode = 1;
} finally {
  await cdp.close();
}
