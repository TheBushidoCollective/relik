#!/usr/bin/env python3
"""Exercise the production TLS filter with OMP in an internal Docker network."""
import importlib.util
import ipaddress
import os
import pathlib
import socket
import ssl
import subprocess
import sys
import tempfile
import threading

sys.dont_write_bytecode = True


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(*args, capture=False, check=True):
    return subprocess.run(args, check=check, text=True,
                          stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                          stderr=subprocess.PIPE if capture else subprocess.DEVNULL)


def main():
    if len(sys.argv) != 4:
        raise SystemExit('expected repository, OMP binary, and native cache')
    root, omp, native = map(pathlib.Path, sys.argv[1:])
    stub = load(root / 'packages/relic-ops/test/autofix-gateway-stub.py', 'stub')
    proxy = load(root / 'packages/relic-ops/bin/autofix-proxy.py', 'proxy')
    network = f'relik-gateway-proof-{os.getpid()}'
    chain, nat = f'RLP{os.getpid()}', f'RLQ{os.getpid()}'
    subnet = None
    target = forwarder = None
    threads, started = [], []
    with tempfile.TemporaryDirectory(prefix='relik-network-proof-') as directory:
        directory = pathlib.Path(directory)
        cert, key = directory / 'cert.pem', directory / 'key.pem'
        try:
            run('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                '-subj', '/CN=gateway.omp.waldrip.net', '-addext', 'subjectAltName=DNS:gateway.omp.waldrip.net',
                '-keyout', str(key), '-out', str(cert))
            target = stub.http.server.ThreadingHTTPServer(('127.0.0.1', 0), stub.Handler)
            target.saw_models = target.saw_stream = False
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            target.socket = tls.wrap_socket(target.socket, server_side=True)
            original_connect = socket.create_connection
            def connect(address, *args, **kwargs):
                if address != ('93.184.216.34', 443):
                    raise AssertionError('unexpected proxy destination')
                return original_connect(('127.0.0.1', target.server_port), *args, **kwargs)
            proxy.socket.create_connection = connect
            run('docker', 'network', 'create', '--internal', network)
            info = run('docker', 'network', 'inspect', '--format',
                       '{{(index .IPAM.Config 0).Gateway}} {{(index .IPAM.Config 0).Subnet}}',
                       network, capture=True).stdout.strip().split()
            gateway, subnet = info
            if ipaddress.ip_address(gateway) not in ipaddress.ip_network(subnet):
                raise SystemExit('invalid bridge')
            forwarder = proxy.Server((gateway, 0), proxy.Handler, '93.184.216.34')
            port = str(forwarder.server_address[1])
            for server in (target, forwarder):
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                threads.append(thread)
                started.append(server)
            run('sudo', 'iptables', '-N', chain)
            run('sudo', 'iptables', '-A', chain, '-d', gateway, '-p', 'tcp', '--dport', port, '-j', 'ACCEPT')
            run('sudo', 'iptables', '-A', chain, '-j', 'DROP')
            run('sudo', 'iptables', '-I', 'INPUT', '1', '-s', subnet, '-j', chain)
            run('sudo', 'iptables', '-t', 'nat', '-N', nat)
            run('sudo', 'iptables', '-t', 'nat', '-A', nat, '-d', gateway, '-p', 'tcp', '--dport', '443', '-j', 'REDIRECT', '--to-ports', port)
            run('sudo', 'iptables', '-t', 'nat', '-I', 'PREROUTING', '1', '-s', subnet, '-j', nat)
            cmd = ['docker', 'run', '--rm', '--network', network, '--add-host', f'{proxy.PROVIDER}:{gateway}',
                   '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                   '--user', f'{os.getuid()}:{os.getgid()}', '--pids-limit', '256', '--memory', '3g',
                   '--ulimit', 'fsize=1048576:1048576', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
                   '--tmpfs', '/home/agent:rw,nosuid,nodev,size=128m',
                   '--mount', f'type=bind,src={root}/.github/omp,dst=/policy,readonly',
                   '--mount', f'type=bind,src={root}/packages/relic-ops/test/autofix-gateway-stub.py,dst=/stub.py,readonly',
                   '--mount', f'type=bind,src={omp},dst=/usr/local/bin/omp,readonly',
                   '--mount', f'type=bind,src={native},dst=/native,readonly',
                   '--mount', f'type=bind,src={cert},dst=/cert.pem,readonly',
                   '--workdir', '/tmp', '--env', 'HOME=/home/agent', '--env', 'PI_NATIVES_DIR=/native',
                   '--env', 'NODE_EXTRA_CA_CERTS=/cert.pem', '--env', f'EXPECTED_BRIDGE={gateway}',
                   'relik-autofix-stub', 'python3', '/stub.py', '/usr/local/bin/omp', '/policy', '--external']
            result = subprocess.run(cmd, text=True, capture_output=True, timeout=90)
            if result.returncode or not target.saw_models or not target.saw_stream:
                print(result.stdout + result.stderr, file=sys.stderr)
                raise SystemExit('sandbox gateway network proof failed')
            print('Internal sandbox gateway, SNI and negative egress proof passed')
        finally:
            if subnet:
                run('sudo', 'iptables', '-t', 'nat', '-D', 'PREROUTING', '-s', subnet, '-j', nat, check=False)
                run('sudo', 'iptables', '-t', 'nat', '-F', nat, check=False)
                run('sudo', 'iptables', '-t', 'nat', '-X', nat, check=False)
                run('sudo', 'iptables', '-D', 'INPUT', '-s', subnet, '-j', chain, check=False)
                run('sudo', 'iptables', '-F', chain, check=False)
                run('sudo', 'iptables', '-X', chain, check=False)
            for server in started:
                server.shutdown()
            for server in (forwarder, target):
                if server:
                    server.server_close()
            for thread in threads:
                thread.join()
            run('docker', 'network', 'rm', network, check=False)


if __name__ == '__main__':
    main()
