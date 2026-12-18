"""Emit sanitized JSONL from this caller only. Default mode contacts /health without credentials."""
import argparse
import http.client
import json
import os
import socket
import ssl
import struct
import sys
import time
from urllib.parse import urlsplit


def tcp_info(sock):
    if not sys.platform.startswith("linux") or not hasattr(socket, "TCP_INFO"):
        return {}
    data = sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 104)
    if len(data) < 104:
        return {}
    # Linux tcp_info: tcpi_rtt/us, tcpi_rttvar/us, tcpi_total_retrans.
    rtt, var = struct.unpack_from("=II", data, 68)
    return {"tcp_rtt_ms": rtt / 1000, "tcp_rttvar_ms": var / 1000,
            "socket_retrans": struct.unpack_from("=I", data, 100)[0]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("origin")
    parser.add_argument("--device", help="Probe a specific device using RMCP_PROBE_TOKEN")
    parser.add_argument("-n", type=int, default=5)
    parser.add_argument("--mode", choices=("legacy", "stateless", "modern"), default="legacy",
                        help="MCP lifecycle: legacy session, authenticated stateless POST, or modern discovery")
    parser.add_argument("--tools-list", action="store_true", help="Measure tool discovery before each ping pair")
    parser.add_argument("--cold", action="store_true", help="Create a connection for each request")
    args = parser.parse_args()
    url = urlsplit(args.origin)
    if (not url.hostname or url.username is not None or url.password is not None or url.query
            or url.fragment or url.path not in ("", "/") or not 1 <= args.n <= 100):
        parser.error("Use a bare origin and 1 to 100 samples")
    if url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("::1", "127.0.0.1")):
        parser.error("Only HTTPS or loopback HTTP is supported")
    tls = ssl.create_default_context() if url.scheme == "https" else None
    token = os.getenv("RMCP_PROBE_TOKEN") if args.device else None
    if args.device and not token:
        parser.error("Authenticated mode requires RMCP_PROBE_TOKEN")
    if not args.device and (args.mode != "legacy" or args.tools_list):
        parser.error("Protocol options require --device")
    session, conn, counter = None, None, 0

    def sample(name):
        nonlocal session, conn, counter
        counter += 1
        if args.cold and conn:
            conn.close()
        row = {"type": "mcp_client", "kind": name, "mode": args.mode,
               "cold": args.cold, "start_ms": time.time_ns() // 1000000}
        row["connection_reused"] = bool(conn and conn.sock is not None)
        start = time.perf_counter()
        if not conn or conn.sock is None:
            conn = http.client.HTTPConnection(url.hostname, url.port or (443 if tls else 80), timeout=10)
            conn.connect()
            row["dns_tcp_ms"] = round((time.perf_counter() - start) * 1000, 3)
            if tls:
                before = time.perf_counter()
                conn.sock = tls.wrap_socket(conn.sock, server_hostname=url.hostname)
                row["tls_ms"] = round((time.perf_counter() - before) * 1000, 3)
        headers = {}
        body = None
        method = "GET"
        if args.device:
            headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
            if session:
                headers["Mcp-Session-Id"] = session
            method = "DELETE" if name == "delete" else "POST"
            if method == "POST":
                msg = {"jsonrpc": "2.0", "id": counter}
                if name == "initialize":
                    msg.update(method=name, params={"protocolVersion": "2025-06-18", "capabilities": {},
                               "clientInfo": {"name": "rmcp-perf", "version": "1"}})
                elif name == "initialized":
                    msg.pop("id")
                    msg.update(method="notifications/initialized")
                elif name in ("tools/list", "server/discover"):
                    msg.update(method=name, params={})
                else:
                    params = {"name": name, "arguments": {"device_id": args.device} if name == "agent_ping" else {}}
                    msg.update(method="tools/call", params=params)
                if args.mode == "modern":
                    headers["Mcp-Protocol-Version"] = "2026-07-28"
                    headers["Mcp-Method"] = msg["method"]
                    msg.setdefault("params", {})["_meta"] = {
                        "io.modelcontextprotocol/protocolVersion": "2026-07-28"}
                body = json.dumps(msg)
        row["request_bytes"] = len(body.encode("utf8")) if body else 0
        conn.request(method, "/mcp" if args.device else "/health", body, headers)
        resp = conn.getresponse()
        row["headers_ms"] = round((time.perf_counter() - start) * 1000, 3)
        # Drain the entire response to keep persistent connections reusable.
        # Bound diagnostic response size; never print the returned tool schemas.
        data = resp.read(4 * 1024 * 1024 + 1)
        if len(data) > 4 * 1024 * 1024:
            conn.close()
            raise RuntimeError("response exceeds probe byte limit")
        row["response_bytes"] = len(data)
        row.update(end_ms=time.time_ns() // 1000000, total_ms=round((time.perf_counter()-start)*1000, 3),
                   status=resp.status, trace_id=resp.getheader("X-Request-ID"))
        if conn.sock:
            row.update(tcp_info(conn.sock))
        if name == "initialize":
            session = resp.getheader("Mcp-Session-Id")
        payload = json.loads(data) if data and resp.status == 200 else {}
        if (resp.status not in (200, 202, 204) or "error" in payload
                or payload.get("result", {}).get("isError") or (name == "initialize" and not session)):
            raise RuntimeError(f"request {name} rejected ({resp.status})")
        print(json.dumps(row), flush=True)

    try:
        if args.device and args.mode == "legacy":
            sample("initialize")
            sample("initialized")
        elif args.device and args.mode == "modern":
            sample("server/discover")
        for _ in range(args.n):
            if args.device:
                if args.tools_list:
                    sample("tools/list")
                sample("gateway_ping")
                sample("agent_ping")
            else:
                sample("health")
    finally:
        try:
            if session:
                sample("delete")
        finally:
            if conn:
                conn.close()


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, http.client.HTTPException, RuntimeError) as exc:
        sys.exit("Probe failed: " + (str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__))
