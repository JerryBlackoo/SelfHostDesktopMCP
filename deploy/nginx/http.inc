# Include once in http {}. Timer values are seconds. Never log request bodies or query strings.
upstream rmcp_backend {
    server 127.0.0.1:8765;
    keepalive 32;
    keepalive_timeout 60s;
}
log_format rmcp_timing escape=json
    '{"type":"mcp_edge","trace_id":"$request_id","end_s":"$msec",'
    '"total_s":"$request_time","connect_s":"$upstream_connect_time",'
    '"header_s":"$upstream_header_time","upstream_s":"$upstream_response_time",'
    '"connection_requests":"$connection_requests","tls_reused":"$ssl_session_reused",'
    '"status":$status,"response_bytes":$body_bytes_sent,'
    '"request_length":$request_length,"http_version":"$server_protocol","connection":"$connection",'
    '"rpc":"$upstream_http_x_rmcp_rpc","kind":"$upstream_http_x_rmcp_tool_kind"}';
