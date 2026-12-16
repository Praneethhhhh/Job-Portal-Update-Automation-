import { execFile } from 'node:child_process';
import { windowsPowerShellPath } from './core.js';
import { fileURLToPath } from 'node:url';
import { startDashboard } from './dashboard.js';
import { windowsTaskStatus } from './operation.js';

try {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const task = await windowsTaskStatus(root, { includeWorkspace: true });
  if (task.state === 'different-installation') {
    console.error('The Windows scheduler uses a different installation. Start the dashboard there to see live activity.');
    console.error(JSON.stringify(task.workspace));
    process.exitCode = 1;
  } else {
    const dashboard = await startDashboard({ root }).catch(error => {
      if (error.code !== 'EADDRINUSE') throw error;
      console.error('Port 4317 is in use. Use the new private link below.');
      return startDashboard({ root, port: 0 });
    });
    console.log(`Private dashboard link: ${dashboard.privateUrl}`);
    if (process.platform === 'win32' && process.argv.includes('--open')) {
      execFile(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command',
        `Start-Process '${dashboard.privateUrl}'`], { windowsHide: true }, error => {
        if (error) console.error('Open the private dashboard link in your browser.');
      });
    }
    console.log('Keep this process running to use the dashboard. The Windows runner works independently.');
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await dashboard.close(); });
  }
} catch {
  console.error('Dashboard could not start. Check local files and whether port 4317 is already in use.');
  process.exitCode = 1;
}
