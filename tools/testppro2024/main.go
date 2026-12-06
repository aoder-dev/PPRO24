// testppro2024.exe — run the panel's own diagnostics inside Premiere Pro and
// write a log.
//
// Premiere Pro has no supported way to execute ExtendScript from an external
// process, so this tool uses the channel the panel already exposes: the CEP
// remote-debugging port set by extension/.debug (8092). It finds the open
// panel, evaluates SPBDiagnostics.run() inside it, and writes the report.
//
//  1. Open Premiere Pro 2024 and a project.
//  2. Window > Extensions > Character Scenepack Builder.
//  3. Run this tool.
//
// The diagnostics themselves live in extension/js/diagnostics.js so they can be
// reviewed and tested with the rest of the panel code.
package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const version = "1.0.0"

/* ── the panel's report shape (extension/js/diagnostics.js) ───────────── */

type check struct {
	ID     string  `json:"id"`
	Status string  `json:"status"`
	MS     float64 `json:"ms"`
	Detail string  `json:"detail"`
	Hint   string  `json:"hint"`
}

type hostInfo struct {
	App     string `json:"app"`
	Version string `json:"version"`
	Locale  string `json:"locale"`
	CEP     string `json:"cep"`
}

type summary struct {
	Pass int     `json:"pass"`
	Fail int     `json:"fail"`
	Skip int     `json:"skip"`
	MS   float64 `json:"ms"`
}

type report struct {
	Version       int      `json:"version"`
	Generated     string   `json:"generated"`
	URL           string   `json:"url"`
	UserAgent     string   `json:"userAgent"`
	Host          hostInfo `json:"host"`
	Panel         string   `json:"panel"`
	ExtensionPath string   `json:"extensionPath"`
	Text          string   `json:"text"`
	Checks        []check  `json:"checks"`
	Notes         []string `json:"notes"`
	Summary       summary  `json:"summary"`
}

/* ── what the panel needs in order to answer ──────────────────────────── */

const evaluateExpression = `(function () {
  if (!window.SPBDiagnostics || typeof SPBDiagnostics.run !== "function") {
    return Promise.resolve({
      ok: false,
      error: "SPBDiagnostics is not loaded. The installed panel is older than this tool: re-install the extension from this repo (js/diagnostics.js and its <script> tag in index.html)."
    });
  }
  return SPBDiagnostics.run().then(function (report) {
    return { ok: true, report: report };
  }, function (error) {
    return { ok: false, error: String((error && (error.stack || error.message)) || error) };
  });
})()`

type envelope struct {
	OK     bool    `json:"ok"`
	Error  string  `json:"error"`
	Report *report `json:"report"`
}

/* ── devtools targets ─────────────────────────────────────────────────── */

type target struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Type  string `json:"type"`
	URL   string `json:"url"`
	WS    string `json:"webSocketDebuggerUrl"`
}

type blocked struct {
	reason string
	hints  []string
}

func (b *blocked) Error() string { return b.reason }

func fetchTargets(endpoint string) ([]target, error) {
	client := &http.Client{Timeout: 6 * time.Second}
	resp, err := client.Get(endpoint)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s answered %s", endpoint, resp.Status)
	}
	var list []target
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		return nil, fmt.Errorf("%s returned no target list: %w", endpoint, err)
	}
	return list, nil
}

func chooseTarget(list []target) target {
	var fallback target
	for _, t := range list {
		if t.WS == "" {
			continue
		}
		if strings.Contains(t.URL, "index.html") || strings.Contains(t.Title, "Scenepack") {
			return t
		}
		if t.Type == "page" && fallback.WS == "" {
			fallback = t
		}
	}
	if fallback.WS != "" {
		return fallback
	}
	for _, t := range list {
		if t.WS != "" {
			return t
		}
	}
	return target{}
}

/* ── minimal RFC 6455 client (text frames only) ───────────────────────── */

type wsConn struct {
	conn net.Conn
	br   *bufio.Reader
}

func dialWS(rawURL string, timeout time.Duration) (*wsConn, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("bad devtools URL %q: %w", rawURL, err)
	}
	host := parsed.Host
	if parsed.Port() == "" {
		host = net.JoinHostPort(parsed.Hostname(), "80")
	}
	conn, err := net.DialTimeout("tcp", host, timeout)
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(timeout))

	key := make([]byte, 16)
	if _, err := rand.Read(key); err != nil {
		conn.Close()
		return nil, err
	}
	path := parsed.RequestURI()
	if path == "" {
		path = "/"
	}
	request := "GET " + path + " HTTP/1.1\r\n" +
		"Host: " + parsed.Host + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + base64.StdEncoding.EncodeToString(key) + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := io.WriteString(conn, request); err != nil {
		conn.Close()
		return nil, err
	}

	br := bufio.NewReader(conn)
	tp := textproto.NewReader(br)
	statusLine, err := tp.ReadLine()
	if err != nil {
		conn.Close()
		return nil, err
	}
	if !strings.Contains(statusLine, "101") {
		conn.Close()
		return nil, fmt.Errorf("the devtools port refused the upgrade: %s", statusLine)
	}
	if _, err := tp.ReadMIMEHeader(); err != nil {
		conn.Close()
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return &wsConn{conn: conn, br: br}, nil
}

func (c *wsConn) close() { c.conn.Close() }

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	if len(payload) > 1<<20 {
		return errors.New("frame too large")
	}
	var header []byte
	header = append(header, 0x80|opcode) // FIN + opcode
	length := len(payload)
	switch {
	case length < 126:
		header = append(header, byte(0x80|length))
	case length < 1<<16:
		header = append(header, 0x80|126, byte(length>>8), byte(length))
	default:
		header = append(header, 0x80|127)
		var size [8]byte
		binary.BigEndian.PutUint64(size[:], uint64(length))
		header = append(header, size[:]...)
	}
	var mask [4]byte
	if _, err := rand.Read(mask[:]); err != nil {
		return err
	}
	header = append(header, mask[:]...)
	masked := make([]byte, length)
	for i := 0; i < length; i++ {
		masked[i] = payload[i] ^ mask[i%4]
	}
	_, err := c.conn.Write(append(header, masked...))
	return err
}

func (c *wsConn) readMessage() ([]byte, error) {
	var message []byte
	for {
		first, err := c.br.ReadByte()
		if err != nil {
			return nil, err
		}
		second, err := c.br.ReadByte()
		if err != nil {
			return nil, err
		}
		fin := first&0x80 != 0
		opcode := first & 0x0f
		masked := second&0x80 != 0
		length := int(second & 0x7f)

		if length == 126 {
			var size [2]byte
			if _, err := io.ReadFull(c.br, size[:]); err != nil {
				return nil, err
			}
			length = int(binary.BigEndian.Uint16(size[:]))
		} else if length == 127 {
			var size [8]byte
			if _, err := io.ReadFull(c.br, size[:]); err != nil {
				return nil, err
			}
			length = int(binary.BigEndian.Uint64(size[:]))
		}
		if length < 0 || length > 64<<20 {
			return nil, errors.New("the panel sent an oversized frame")
		}

		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, mask[:]); err != nil {
				return nil, err
			}
		}
		payload := make([]byte, length)
		if _, err := io.ReadFull(c.br, payload); err != nil {
			return nil, err
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i%4]
			}
		}

		switch opcode {
		case 0x8: // close
			return nil, io.EOF
		case 0x9: // ping
			_ = c.writeFrame(0xA, payload)
			continue
		case 0xA: // pong
			continue
		case 0x0, 0x1:
			message = append(message, payload...)
			if fin {
				return message, nil
			}
		default:
			// Binary/unknown frames are not used by the DevTools protocol here.
			continue
		}
	}
}

/* ── devtools exchange ────────────────────────────────────────────────── */

type cdpResponse struct {
	ID     int `json:"id"`
	Result *struct {
		Result struct {
			Type        string          `json:"type"`
			Value       json.RawMessage `json:"value"`
			Description string          `json:"description"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text      string `json:"text"`
			Exception *struct {
				Description string `json:"description"`
			} `json:"exception"`
		} `json:"exceptionDetails"`
	} `json:"result"`
	Error *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func (c *wsConn) evaluate(expression string, timeout time.Duration) (*envelope, error) {
	request, err := json.Marshal(map[string]interface{}{
		"id":     1,
		"method": "Runtime.evaluate",
		"params": map[string]interface{}{
			"expression":    expression,
			"awaitPromise":  true,
			"returnByValue": true,
		},
	})
	if err != nil {
		return nil, err
	}
	if err := c.writeFrame(0x1, request); err != nil {
		return nil, fmt.Errorf("sending the checks to the panel: %w", err)
	}

	deadline := time.Now().Add(timeout)
	for {
		_ = c.conn.SetReadDeadline(deadline)
		payload, err := c.readMessage()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil, errors.New("the panel closed the devtools connection")
			}
			return nil, fmt.Errorf("waiting for the panel: %w", err)
		}
		var response cdpResponse
		if err := json.Unmarshal(payload, &response); err != nil {
			continue // an event we do not use
		}
		if response.ID != 1 {
			continue
		}
		if response.Error != nil {
			return nil, fmt.Errorf("devtools error %d: %s", response.Error.Code, response.Error.Message)
		}
		if response.Result == nil {
			return nil, errors.New("the panel sent an empty devtools response")
		}
		if details := response.Result.ExceptionDetails; details != nil {
			text := details.Text
			if details.Exception != nil && details.Exception.Description != "" {
				text = details.Exception.Description
			}
			return nil, fmt.Errorf("the checks threw inside the panel: %s", strings.TrimSpace(text))
		}
		if len(response.Result.Result.Value) == 0 {
			return nil, fmt.Errorf("the panel returned a %q value instead of the report",
				response.Result.Result.Type)
		}
		var result envelope
		if err := json.Unmarshal(response.Result.Result.Value, &result); err != nil {
			return nil, fmt.Errorf("the panel's report is not JSON: %w", err)
		}
		return &result, nil
	}
}

/* ── collecting ───────────────────────────────────────────────────────── */

func collect(port int, timeout time.Duration) (*report, error) {
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	targets, err := fetchTargets(base + "/json/list")
	if err != nil || len(targets) == 0 {
		alternative, altErr := fetchTargets(base + "/json")
		if altErr == nil && len(alternative) > 0 {
			targets, err = alternative, nil
		} else if err == nil {
			err = altErr
		}
	}
	if err != nil || len(targets) == 0 {
		detail := "no answer"
		if err != nil {
			detail = err.Error()
		}
		return nil, &blocked{
			reason: fmt.Sprintf("No panel is listening on 127.0.0.1:%d (%s).", port, detail),
			hints: []string{
				"Open Premiere Pro, load a project, then open Window > Extensions > Character Scenepack Builder.",
				"Leave the panel open and run this tool again; it only takes a few seconds.",
				"If the panel is open, the debug port is probably off: keep extension/.debug in the installed",
				"extension folder and enable PlayerDebugMode (tools/install-cep.sh prints the command).",
			},
		}
	}

	chosen := chooseTarget(targets)
	if chosen.WS == "" {
		return nil, &blocked{
			reason: "The debug port answered, but no panel page was among its targets.",
			hints: []string{
				"Open Window > Extensions > Character Scenepack Builder (the panel, not the Extensions menu).",
				fmt.Sprintf("Targets seen: %s", targetSummary(targets)),
			},
		}
	}

	conn, err := dialWS(chosen.WS, 20*time.Second)
	if err != nil {
		return nil, &blocked{
			reason: fmt.Sprintf("Could not attach to the panel's devtools socket: %v", err),
			hints: []string{
				"Close and reopen the panel, then run this tool again.",
				"Another debugger may already be attached; close the Chrome devtools tab for port " +
					fmt.Sprint(port) + " and retry.",
			},
		}
	}
	defer conn.close()

	result, err := conn.evaluate(evaluateExpression, timeout)
	if err != nil {
		return nil, err
	}
	if !result.OK {
		return nil, errors.New(result.Error)
	}
	if result.Report == nil {
		return nil, errors.New("the panel answered without a report")
	}
	return result.Report, nil
}

func targetSummary(list []target) string {
	parts := make([]string, 0, len(list))
	for _, t := range list {
		title := t.Title
		if title == "" {
			title = t.URL
		}
		parts = append(parts, fmt.Sprintf("%q", title))
	}
	if len(parts) == 0 {
		return "(none)"
	}
	return strings.Join(parts, ", ")
}

/* ── log ──────────────────────────────────────────────────────────────── */

func buildLog(rep *report, runErr error, started time.Time) (string, int) {
	var out strings.Builder
	pad := func(status string) string { return fmt.Sprintf("%-4s", status) }

	fmt.Fprintf(&out, "testppro2024 v%s - Character Scenepack Builder diagnostics\n", version)
	fmt.Fprintf(&out, "generated  %s\n", started.Format("2006-01-02 15:04:05"))
	fmt.Fprintf(&out, "exe        %s (%s/%s)\n", executablePath(), runtime.GOOS, runtime.GOARCH)

	if rep == nil {
		status := "FAILED"
		var hints []string
		var reason string
		var asBlocked *blocked
		if errors.As(runErr, &asBlocked) {
			status = "BLOCKED"
			hints = asBlocked.hints
			reason = asBlocked.reason
		} else if runErr != nil {
			reason = runErr.Error()
		}
		fmt.Fprintf(&out, "status     %s\n", status)
		fmt.Fprintf(&out, "reason     %s\n", reason)
		if len(hints) > 0 {
			fmt.Fprintf(&out, "\nwhat to do\n")
			for _, hint := range hints {
				fmt.Fprintf(&out, "  %s\n", hint)
			}
		}
		out.WriteString("\nNothing was changed in the project.\n")
		if status == "BLOCKED" {
			return out.String(), 2
		}
		return out.String(), 1
	}

	fmt.Fprintf(&out, "panel      %s (v%s)\n", rep.URL, rep.Panel)
	fmt.Fprintf(&out, "premiere   %s %s", rep.Host.App, rep.Host.Version)
	if rep.Host.CEP != "" {
		fmt.Fprintf(&out, " | CEP %s", rep.Host.CEP)
	}
	out.WriteString("\n")
	if rep.ExtensionPath != "" {
		fmt.Fprintf(&out, "extension  %s\n", rep.ExtensionPath)
	}
	fmt.Fprintf(&out, "user agent %s\n", rep.UserAgent)
	fmt.Fprintf(&out, "summary    PASS %d | FAIL %d | SKIP %d | %.0f ms\n\n",
		rep.Summary.Pass, rep.Summary.Fail, rep.Summary.Skip, rep.Summary.MS)

	for _, row := range rep.Checks {
		fmt.Fprintf(&out, "%s %-16s %6.0f ms  %s\n", pad(row.Status), row.ID, row.MS, row.Detail)
		if row.Hint != "" {
			fmt.Fprintf(&out, "     hint: %s\n", row.Hint)
		}
	}

	if len(rep.Notes) > 0 {
		out.WriteString("\nnotes\n")
		for _, note := range rep.Notes {
			fmt.Fprintf(&out, "  - %s\n", note)
		}
	}

	if rep.Text != "" {
		out.WriteString("\n--- panel report (the Diagnostics button's text) ---\n")
		out.WriteString(rep.Text)
		if !strings.HasSuffix(rep.Text, "\n") {
			out.WriteString("\n")
		}
	}

	out.WriteString("\nRead-only run: the diagnostics scan, dry-run the plan and let the panel's\n")
	out.WriteString("self-test create and delete its own throwaway bin and sequence.\n")

	status := 0
	if rep.Summary.Fail > 0 {
		status = 1
	}
	return out.String(), status
}

func executablePath() string {
	path, err := os.Executable()
	if err != nil {
		return "(unknown)"
	}
	return path
}

func writeLog(text, override string, started time.Time) string {
	dir := override
	if dir == "" {
		if home, err := os.UserHomeDir(); err == nil {
			dir = filepath.Join(home, "Documents", "ScenePack Builder")
		}
	}
	if dir == "" {
		dir = "."
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		dir = os.TempDir()
	}

	base := "testppro2024-" + started.Format("20060102-150405")
	path := filepath.Join(dir, base+".log")
	for suffix := 2; suffix < 100; suffix++ {
		if _, err := os.Stat(path); os.IsNotExist(err) {
			break
		}
		path = filepath.Join(dir, base+"-"+strconv.Itoa(suffix)+".log")
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		path = filepath.Join(os.TempDir(), filepath.Base(path))
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			return ""
		}
	}
	latest := filepath.Join(filepath.Dir(path), "testppro2024-latest.log")
	_ = os.WriteFile(latest, []byte(text), 0o644)
	return path
}

func pause() {
	info, err := os.Stdin.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return // piped: nobody is watching a window
	}
	fmt.Print("\nPress Enter to close...")
	_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
}

func main() {
	port := flag.Int("port", 8092, "CEP remote-debugging port (extension/.debug)")
	outDir := flag.String("out", "", "log folder (default: Documents\\ScenePack Builder)")
	noPause := flag.Bool("no-pause", false, "do not wait for Enter before closing")
	timeout := flag.Duration("timeout", 4*time.Minute, "how long the panel checks may take")
	flag.Parse()

	started := time.Now()
	rep, runErr := collect(*port, *timeout)
	text, status := buildLog(rep, runErr, started)
	path := writeLog(text, *outDir, started)

	fmt.Print(text)
	if path != "" {
		fmt.Println("\nLog: " + path)
	} else {
		fmt.Println("\nCould not write the log file; the text above is the whole report.")
	}

	if !*noPause {
		pause()
	}
	os.Exit(status)
}
