import http from 'node:http';
import { spawn } from 'node:child_process';
const PORT = 8099;
const procs = new Set();
const srv = http.createServer((req, res) => {
  const p = spawn('ffmpeg', ['-hide_banner','-loglevel','error','-nostdin','-re','-f','lavfi','-i','testsrc2=size=640x360:rate=15','-c:v','mjpeg','-q:v','6','-pix_fmt','yuvj420p','-f','mpjpeg','-'], { stdio:['ignore','pipe','pipe'] });
  procs.add(p);
  res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=ffmpeg' });
  p.stdout.pipe(res);
  res.on('close', () => { try { p.kill('SIGKILL'); } catch {} procs.delete(p); });
});
srv.listen(PORT, '127.0.0.1', async () => {
  const url = `http://127.0.0.1:${PORT}/video.mjpg`;
  const r = await fetch('http://localhost:8080/api/cameras', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ward 3 dome camera (simulated)', url }),
  });
  const d = await r.json();
  console.log('CAMERA_ID=' + (d.camera?.id || 'ERR ' + JSON.stringify(d)));
});
process.on('SIGTERM', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } srv.close(); process.exit(0); });
