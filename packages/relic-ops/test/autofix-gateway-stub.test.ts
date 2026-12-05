import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const stub = fileURLToPath(
  new URL('./autofix-gateway-stub.py', import.meta.url)
);

test('fake gateway rejects oversized requests and unapproved tools', () => {
  const script = `
import http.client, importlib.util, json, sys, threading
s=importlib.util.spec_from_file_location('stub',sys.argv[1]); p=importlib.util.module_from_spec(s); s.loader.exec_module(p)
server=p.http.server.ThreadingHTTPServer(('127.0.0.1',0),p.Handler)
thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
def send(body):
 c=http.client.HTTPConnection('127.0.0.1',server.server_port,timeout=3)
 c.request('POST','/v1/pi/stream',body,{'Authorization':'Bearer '+p.TOKEN})
 response=c.getresponse(); status=response.status; response.read(); c.close(); return status
try:
 assert send(b'x'*1500001)==413
 def body(names): return json.dumps({'modelId':p.MODEL,'context':{'tools':[{'name':name} for name in names]}}).encode()
 assert send(body(['read','grep','edit','bash','task']))==400
 assert send(body(['read','grep','edit','bash']))==200
finally:
 server.shutdown(); server.server_close(); thread.join()
`;
  const result = spawnSync('python3', ['-c', script, stub], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(result.status, result.stderr).toBe(0);
});
