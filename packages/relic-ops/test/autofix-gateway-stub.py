#!/usr/bin/env python3
"""Exercise the checked-in gateway config against a local, credential-free stub."""
import http.server
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import threading

TOKEN = '0123456789abcdef' * 4
MODEL = 'claude-sonnet-5-5'
usage = {'input': 1, 'output': 1, 'cacheRead': 0, 'cacheWrite': 0,
         'totalTokens': 2, 'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0, 'total': 0}}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def authorized(self):
        return self.headers.get('Authorization') == 'Bearer ' + TOKEN

    def send_body(self, content_type, body):
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != '/v1/pi/models' or not self.authorized():
            self.send_error(403)
            return
        self.server.saw_models = True
        model = {'id': MODEL, 'name': 'Fixture Sonnet', 'api': 'anthropic-messages',
                 'provider': 'anthropic', 'reasoning': True, 'input': ['text'],
                 'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0},
                 'contextWindow': 200000, 'maxTokens': 8192}
        self.send_body('application/json', json.dumps({'models': [model]}).encode())

    def do_POST(self):
        if self.path != '/v1/pi/stream' or not self.authorized():
            self.send_error(403)
            return
        body = self.rfile.read(int(self.headers['Content-Length']))
        # OMP 19.2.1 serializes runtime fields in every pi-native tool object.
        # Four permitted tools currently produce about 1.2 MB, not 100 KB.
        if len(body) > 1_500_000:
            self.send_error(413)
            return
        request = json.loads(body)
        tools = request.get('context', {}).get('tools', [])
        if {tool.get('name') for tool in tools} != {'read', 'grep', 'edit', 'bash'}:
            self.send_error(400)
            return
        if request.get('modelId') not in (MODEL, 'anthropic/' + MODEL):
            self.send_error(400)
            return
        self.server.saw_stream = True
        message = {'role': 'assistant', 'content': [{'type': 'text', 'text': 'gateway-stub-ok'}],
                   'api': 'anthropic-messages', 'provider': 'anthropic', 'model': MODEL,
                   'usage': usage, 'stopReason': 'stop', 'timestamp': 0}
        empty = {**message, 'content': []}
        started = {**message, 'content': [{'type': 'text', 'text': ''}]}
        events = [{'type': 'start', 'partial': empty},
                  {'type': 'text_start', 'contentIndex': 0, 'partial': started},
                  {'type': 'text_delta', 'contentIndex': 0, 'delta': 'gateway-stub-ok', 'partial': message},
                  {'type': 'text_end', 'contentIndex': 0, 'content': 'gateway-stub-ok', 'partial': message},
                  {'type': 'done', 'reason': 'stop', 'message': message}]
        body = ''.join('data: ' + json.dumps(event) + '\n\n' for event in events) + 'data: [DONE]\n\n'
        self.send_body('text/event-stream', body.encode())


def main():
    external = len(sys.argv) == 4 and sys.argv[3] == '--external'
    if len(sys.argv) != 3 and not external:
        raise SystemExit('expected OMP executable and policy directory')
    server = None if external else http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = None
    if server:
        server.saw_models = server.saw_stream = False
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix='relik-gateway-stub-') as directory:
            agent = pathlib.Path(directory) / 'agent'
            agent.mkdir()
            policy = pathlib.Path(sys.argv[2])
            for name in ('RULES.md', 'config.yml', 'models.yml'):
                shutil.copyfile(policy / name, agent / name)
            models = agent / 'models.yml'
            source = models.read_text()
            gateway = 'https://gateway.omp.waldrip.net'
            if source.count(gateway) != 1:
                raise SystemExit('gateway configuration refused')
            if server:
                models.write_text(source.replace(gateway, 'http://127.0.0.1:' + str(server.server_port)))
            else:
                import socket
                expected = os.environ['EXPECTED_BRIDGE']
                if socket.gethostbyname('gateway.omp.waldrip.net') != expected:
                    raise SystemExit('gateway hostname did not resolve to the bridge')
                try:
                    socket.getaddrinfo('example.com', 443)
                except socket.gaierror:
                    pass
                else:
                    raise SystemExit('external DNS lookup was allowed')
                for address in [('192.0.2.1', 443), (expected, 22)]:
                    try:
                        with socket.create_connection(address, timeout=2):
                            raise SystemExit('unexpected network access')
                    except OSError:
                        pass
                import ssl
                try:
                    with socket.create_connection((expected, 443), timeout=2) as raw:
                        ssl.create_default_context().wrap_socket(raw, server_hostname='example.com')
                    raise SystemExit('non-gateway TLS SNI was accepted')
                except (OSError, ssl.SSLError):
                    pass
            env = {'PATH': os.environ['PATH'], 'HOME': directory, 'PI_CODING_AGENT_DIR': str(agent),
                   'OMP_SKIP_SETUP': '1', 'PI_NO_TITLE': '1', 'OMP_GATEWAY_TOKEN': TOKEN}
            if os.environ.get('PI_NATIVES_DIR'):
                env['PI_NATIVES_DIR'] = os.environ['PI_NATIVES_DIR']
            if external:
                env['NODE_EXTRA_CA_CERTS'] = os.environ['NODE_EXTRA_CA_CERTS']
            result = subprocess.run([sys.argv[1], '-p', '--auto-approve', '--no-title', '--no-session',
                                     '--no-tools', '--tools', 'read,grep,edit,bash', '--no-skills',
                                     '--no-extensions', '--config', str(agent / 'config.yml'), '--model', '@task',
                                     'Reply with the requested fixture text.'],
                                    cwd=directory, env=env, text=True, capture_output=True, timeout=60)
            if result.returncode != 0 or 'gateway-stub-ok' not in result.stdout:
                print(result.stdout + result.stderr, file=sys.stderr)
                raise SystemExit('OMP gateway stub failed')
            if server and (not server.saw_models or not server.saw_stream):
                raise SystemExit('OMP did not use both pi-native routes')
            for path in agent.rglob('*'):
                if path.is_file() and TOKEN.encode() in path.read_bytes():
                    raise SystemExit('OMP wrote the fixture token to agent state')
            print('OMP pi-native gateway stub passed')
    finally:
        if server:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == '__main__':
    main()
