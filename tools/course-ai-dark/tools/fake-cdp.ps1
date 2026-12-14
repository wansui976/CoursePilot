# fake-cdp.ps1 -- fake CDP endpoint for negative tests (ASCII only, on purpose)
#
# Purpose: emulate an endpoint where HTTP works (/json/version, /json/list) but the
# WebSocket handshake never completes. Used to verify that `cai-dark-inject --status`
# gives up with exit=8 (probe timeout != not injected) instead of hanging ~21s until
# the launcher kills it and then misreporting the page as missing __CAI_DARK__.
#
# Encoding note: keep this file pure ASCII. powershell.exe 5.1 reads a BOM-less .ps1
# as ANSI(OEM 936); UTF-8 Chinese comments then decode into noise and can unbalance
# the parser (symptom: "The assignment expression is not valid" pointing at param()).
#
# HttpListener is avoided on purpose: registering a http://127.0.0.1:PORT/ prefix needs
# a URL ACL (admin), and this test must run unprivileged. Raw TcpListener has no such
# requirement, so the HTTP surface is written by hand.
param(
    [int]$HttpPort = 9411,
    [int]$WsPort = 9412,
    [int]$Seconds = 60
)

$ErrorActionPreference = 'Stop'
$deadline = (Get-Date).AddSeconds($Seconds)

$http = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $HttpPort)
$http.Start()
$ws = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $WsPort)
$ws.Start()

$stalled = New-Object System.Collections.ArrayList
$served = 0
$utf8 = New-Object System.Text.UTF8Encoding($false)
$CRLF = [string]([char]13) + [string]([char]10)

function Send-Http($client, [string]$body) {
    $bytes = $utf8.GetBytes($body)
    $head = 'HTTP/1.1 200 OK' + $CRLF +
            'Content-Type: application/json; charset=utf-8' + $CRLF +
            'Content-Length: ' + $bytes.Length + $CRLF +
            'Connection: close' + $CRLF + $CRLF
    $hb = $utf8.GetBytes($head)
    $s = $client.GetStream()
    $s.Write($hb, 0, $hb.Length)
    $s.Write($bytes, 0, $bytes.Length)
    $s.Flush()
    $client.Close()
}

while ((Get-Date) -lt $deadline) {
    # WS surface: accept and never handshake, so the client waits forever.
    if ($ws.Pending()) {
        [void]$stalled.Add($ws.AcceptTcpClient())
    }

    # HTTP surface: read one request line, answer with fake CDP JSON.
    if ($http.Pending()) {
        $c = $http.AcceptTcpClient()
        try {
            $c.ReceiveTimeout = 500
            $ns = $c.GetStream()
            $buf = New-Object byte[] 2048
            $n = 0
            try { $n = $ns.Read($buf, 0, $buf.Length) } catch {}
            $req = ''
            if ($n -gt 0) { $req = $utf8.GetString($buf, 0, $n) }
            $first = ($req -split $CRLF)[0]
            $path = '/'
            if ($first -match '^\S+\s+(\S+)') { $path = $matches[1] }

            if ($path -like '/json/version*') {
                $body = '{"Browser":"Edg/158.0.4370.61","Protocol-Version":"1.3",' +
                        '"webSocketDebuggerUrl":"ws://127.0.0.1:' + $WsPort + '/devtools/browser/fake"}'
                Send-Http $c $body
                $served++
            }
            elseif ($path -like '/json/list*') {
                $body = '[{"type":"page","title":"fake","url":"http://tauri.localhost/",' +
                        '"webSocketDebuggerUrl":"ws://127.0.0.1:' + $WsPort + '/devtools/page/FAKE"}]'
                Send-Http $c $body
                $served++
            }
            else {
                $b = $utf8.GetBytes('{}')
                $h = 'HTTP/1.1 404 Not Found' + $CRLF + 'Content-Length: 2' + $CRLF + 'Connection: close' + $CRLF + $CRLF
                $hb = $utf8.GetBytes($h)
                $ns.Write($hb, 0, $hb.Length)
                $ns.Write($b, 0, $b.Length)
                $ns.Flush()
                $c.Close()
            }
        }
        catch {
            try { $c.Close() } catch {}
        }
    }
}

foreach ($c in $stalled) { try { $c.Close() } catch {} }
try { $ws.Stop() } catch {}
try { $http.Stop() } catch {}
'srv served=' + $served + ' stalledWs=' + $stalled.Count
