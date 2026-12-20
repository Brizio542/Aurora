#!/usr/bin/env python3
"""Avvia Aurora in locale: poi apri http://localhost:8080 in Chrome/Edge e clicca 'Installa'."""
import http.server, socketserver, os, webbrowser
os.chdir(os.path.dirname(os.path.abspath(__file__)))
PORT = 8080
class H(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.webmanifest': 'application/manifest+json', '.js': 'text/javascript'}
with socketserver.TCPServer(('127.0.0.1', PORT), H) as s:
    print(f'Aurora attiva su http://localhost:{PORT}  (Ctrl+C per fermare)')
    webbrowser.open(f'http://localhost:{PORT}')
    s.serve_forever()
