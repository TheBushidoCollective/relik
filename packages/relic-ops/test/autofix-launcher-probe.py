#!/usr/bin/env python3
"""Run the actual sandbox launcher with a fake TLS gateway and fake token."""
import importlib.util
import os
import pathlib
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading

sys.dont_write_bytecode = True


def load(path):
    spec = importlib.util.spec_from_file_location('gateway_fixture', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    if len(sys.argv) != 3:
        raise SystemExit('expected repository and runner temp')
    root, runner = map(pathlib.Path, sys.argv[1:])
    stub = load(root / 'packages/relic-ops/test/autofix-gateway-stub.py')
    work, prompt, agent = (runner / name for name in ('autofix-work', 'autofix-prompt', 'omp-agent'))
    if any(path.exists() or path.is_symlink() for path in (work, prompt, agent)):
        raise SystemExit('fixture paths already exist')
    target = None
    thread = None
    with tempfile.TemporaryDirectory(prefix='relik-launcher-proof-', dir=runner) as temp:
        temp = pathlib.Path(temp)
        cert, key = temp / 'cert.pem', temp / 'key.pem'
        workspace = temp / 'workspace'
        proxy_dir = workspace / 'packages/relic-ops/bin'
        proxy_dir.mkdir(parents=True)
        (workspace / '.github').mkdir()
        shutil.copytree(root / '.github/omp', workspace / '.github/omp')
        try:
            subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                            '-subj', '/CN=gateway.omp.waldrip.net',
                            '-addext', 'subjectAltName=DNS:gateway.omp.waldrip.net',
                            '-keyout', str(key), '-out', str(cert)], check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            target = stub.http.server.ThreadingHTTPServer(('127.0.0.1', 0), stub.Handler)
            target.saw_models = target.saw_stream = False
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            target.socket = tls.wrap_socket(target.socket, server_side=True)
            thread = threading.Thread(target=target.serve_forever, daemon=True)
            thread.start()
            actual = root / 'packages/relic-ops/bin/autofix-proxy.py'
            (proxy_dir / 'autofix-proxy.py').write_text(f'''import importlib.util, socket, sys
s=importlib.util.spec_from_file_location('actual_proxy',{str(actual)!r})
p=importlib.util.module_from_spec(s); s.loader.exec_module(p)
original=socket.create_connection
def connect(address,*args,**kwargs):
 if address != (sys.argv[3],443): raise OSError('unexpected destination')
 return original(('127.0.0.1',{target.server_port}),*args,**kwargs)
p.socket.create_connection=connect
with p.Server((sys.argv[1],int(sys.argv[2])),p.Handler,sys.argv[3]) as server:
 print('ready',flush=True)
 server.serve_forever()
''')
            (temp / 'Dockerfile').write_text('FROM relik-autofix-stub\nCOPY cert.pem /usr/local/share/ca-certificates/fixture.crt\nRUN update-ca-certificates >/dev/null\n')
            subprocess.run(['docker', 'build', '-q', '-t', 'relik-autofix-sandbox', str(temp)],
                           check=True, stdout=subprocess.DEVNULL)
            work.mkdir()
            subprocess.run(['git', 'init', '-q', str(work)], check=True)
            prompt.write_text('Reply with the fixture text.\n')
            env = {'PATH': os.environ['PATH'], 'HOME': str(temp), 'GITHUB_WORKSPACE': str(workspace),
                   'RUNNER_TEMP': str(runner), 'GITHUB_REPOSITORY': 'TheBushidoCollective/relik',
                   'OMP_GATEWAY_TOKEN': stub.TOKEN}
            bun = pathlib.Path(shutil.which('bun')).resolve()
            result = subprocess.run(['timeout', '--kill-after=5s', '90s', 'bash',
                                     str(root / '.github/scripts/run-agent-container.sh'), str(work), str(prompt),
                                     str(runner / 'omp-19.2.1/omp'), str(bun)],
                                    env=env, text=True, capture_output=True, timeout=100)
            if result.returncode or not target.saw_models or not target.saw_stream:
                print(result.stdout + result.stderr, file=sys.stderr)
                raise SystemExit('actual sandbox launcher proof failed')
            print('Actual sandbox launcher and fake pi-native gateway passed')
        finally:
            if target and thread:
                target.shutdown()
                thread.join()
            if target:
                target.server_close()
            for path in (work, agent):
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
            prompt.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
