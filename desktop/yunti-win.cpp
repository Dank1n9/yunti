// 云梯 yunti 桌面版（C++ / Win32 + GDI+ 自绘界面，适配 Per-Monitor DPI）
// 功能内核复用内嵌的 yunti CLI 运行时（node.exe + cli，RCDATA 资源，首次运行解压到 %LOCALAPPDATA%\yunti-desktop\runtime）。
#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <shellapi.h>
#include <objidl.h>
#include <propidl.h>
#include <gdiplus.h>
#include <string>
#include <vector>
#include <thread>
#include <mutex>
#include <cstdint>

#ifndef EM_SETLIMITTEXT
#define EM_SETLIMITTEXT (ECM_FIRST + 5)
#endif

static const wchar_t* APP_VERSION = L"0.3.0";
static const wchar_t* DEFAULT_SERVER = L"wss://yunti.shiorko.dpdns.org/ws";
static const wchar_t* RUNTIME_REV = L"yunti-cli-0.3.0";

enum {
    WM_APP_LOG = WM_APP + 1,
    WM_APP_ONCE = WM_APP + 2,
    WM_APP_REPAINT = WM_APP + 3,
};

// 自绘控件的点击 id
enum {
    ID_TAB0 = 1, ID_TAB1, ID_TAB2, ID_TAB3, ID_TAB4,
    ID_APPLY = 10, ID_STATUS, ID_ADMIN, ID_CLEAR, ID_AUTO,
    ID_AGENT_BTN = 20, ID_CONN_BTN, ID_FWD_BTN,
    ID_ALLOW0 = 30, ID_ALLOW1, ID_ALLOW2,
    ID_P2P0 = 40, ID_P2P1, ID_P2P2,
    ID_PROTO0 = 50, ID_PROTO1,
    ID_GAME_HOST = 60, ID_GAME_JOIN,
    ID_GAME_CHIP0 = 70,
    // 原生 EDIT 控件 id
    ED_SERVER = 400, ED_ROOM, ED_KEY, ED_CONTACT, ED_LABEL, ED_NOTE,
    ED_AGENT_NAME, ED_ALLOW_EXTRA, ED_TARGET, ED_SOCKS, ED_HTTP,
    ED_FWD_AGENT, ED_FWD_LISTEN, ED_FWD_TARGET, ED_RESULT, ED_LOG,
    ED_GAME_PORTS, ED_GAME_HOST,
};

HINSTANCE g_hinst = nullptr;
HWND g_hwnd = nullptr;
std::wstring g_runtimeDir;
static UINT g_dpi = 96;
static float g_scale = 1.0f;

// GDI+ 资源
static Gdiplus::FontFamily* g_ff = nullptr;
static Gdiplus::Font *gF_body = nullptr, *gF_bold = nullptr, *gF_small = nullptr, *gF_title = nullptr, *gF_logo = nullptr, *gF_seal = nullptr, *gF_btn = nullptr, *gF_btnBold = nullptr, *gF_section = nullptr;
static HFONT gH_edit = nullptr, gH_log = nullptr;

static void del_fonts() {
    for (Gdiplus::Font** f : { &gF_body, &gF_bold, &gF_small, &gF_title, &gF_logo, &gF_seal, &gF_btn, &gF_btnBold, &gF_section }) {
        if (*f) { delete *f; *f = nullptr; }
    }
}

static void mk_fonts() {
    del_fonts();
    auto mk = [](float px, int style) { return new Gdiplus::Font(g_ff, px * g_scale, style, Gdiplus::UnitPixel); };
    gF_body = mk(14.5f, Gdiplus::FontStyleRegular);
    gF_bold = mk(14.5f, Gdiplus::FontStyleBold);
    gF_small = mk(12.5f, Gdiplus::FontStyleRegular);
    gF_title = mk(21.0f, Gdiplus::FontStyleBold);
    gF_logo = mk(23.0f, Gdiplus::FontStyleBold);
    gF_seal = mk(20.0f, Gdiplus::FontStyleBold);
    gF_btn = mk(14.0f, Gdiplus::FontStyleRegular);
    gF_btnBold = mk(14.5f, Gdiplus::FontStyleBold);
    gF_section = mk(16.0f, Gdiplus::FontStyleBold);
    if (gH_edit) DeleteObject(gH_edit);
    if (gH_log) DeleteObject(gH_log);
    gH_edit = CreateFontW(-(int)(14.5f * g_scale + 0.5f), 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_DONTCARE, L"Microsoft YaHei UI");
    gH_log = CreateFontW(-(int)(12.5f * g_scale + 0.5f), 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_DONTCARE, L"Consolas");
}

static int S(float v) { return (int)(v * g_scale + 0.5f); }

// ───────────────────────── 颜色 ─────────────────────────

static Gdiplus::Color C(int r, int g, int b, int a = 255) { return Gdiplus::Color((BYTE)a, (BYTE)r, (BYTE)g, (BYTE)b); }
static const Gdiplus::Color COL_PAPER = C(0xf6, 0xf3, 0xea);
static const Gdiplus::Color COL_SURFACE = C(0xff, 0xfd, 0xf7);
static const Gdiplus::Color COL_INK = C(0x1b, 0x20, 0x1c);
static const Gdiplus::Color COL_INK2 = C(0x4d, 0x56, 0x4f);
static const Gdiplus::Color COL_MUTED = C(0x7b, 0x83, 0x7b);
static const Gdiplus::Color COL_LINE = C(28, 46, 34, 34);
static const Gdiplus::Color COL_LINE_STRONG = C(28, 46, 34, 66);
static const Gdiplus::Color COL_PINE = C(0x2f, 0x6b, 0x4f);
static const Gdiplus::Color COL_PINE_DARK = C(0x1f, 0x4c, 0x37);
static const Gdiplus::Color COL_PINE_SOFT = C(0xea, 0xf2, 0xe4);
static const Gdiplus::Color COL_PINE_CONT = C(0xdb, 0xea, 0xd8);
static const Gdiplus::Color COL_OK = C(0x2f, 0x86, 0x55);
static const Gdiplus::Color COL_WARN = C(0x9a, 0x5b, 0x2f);
static const Gdiplus::Color COL_DISABLED_BG = C(0xd9, 0xdd, 0xd2);
static const Gdiplus::Color COL_WHITE = C(0xff, 0xff, 0xff);

// ───────────────────────── 状态 ─────────────────────────

struct R { int x = 0, y = 0, w = 0, h = 0; };
struct Hot { int id; R r; bool enabled; int tab; };

static HWND g_eServer = nullptr, g_eRoom = nullptr, g_eKey = nullptr, g_eContact = nullptr, g_eLabel = nullptr, g_eNote = nullptr;
static HWND g_eAgentName = nullptr, g_eAllowExtra = nullptr, g_eTarget = nullptr, g_eSocks = nullptr, g_eHttp = nullptr;
static HWND g_eFwdAgent = nullptr, g_eFwdListen = nullptr, g_eFwdTarget = nullptr, g_eResult = nullptr, g_eLog = nullptr;
static HWND g_eGamePorts = nullptr, g_eGameHost = nullptr;
static std::vector<HWND> g_allEdits;

static R g_rCard, g_rLogCard;
static R g_rTab[5], g_rApply, g_rStatus, g_rAdmin, g_rClear, g_rAuto, g_rAgentBtn, g_rConnBtn, g_rFwdBtn;
static R g_rAllow[3], g_rP2P[3], g_rProto[2];
static R g_rServer, g_rRoom, g_rKey, g_rContact, g_rLabel, g_rNote, g_rResult, g_rLog;
static R g_rAgentName, g_rAllowExtra, g_rTarget, g_rSocks, g_rHttp, g_rFwdAgent, g_rFwdListen, g_rFwdTarget;
static std::vector<Hot> g_hots;
static R g_rGameChip[8], g_rGamePorts, g_rGameHost, g_rGameHostBtn, g_rGameJoinBtn;
static std::vector<HANDLE> g_game_procs;
static bool g_game_run = false;
static int g_game_idx = 0;
static std::wstring g_game_hint1, g_game_hint2;

static bool valid_port(const std::wstring& raw);
static std::vector<std::wstring> split_items(const std::wstring& s);

struct GamePreset { const wchar_t* name; const wchar_t* ports; };
static const GamePreset GAME_PRESETS[8] = {
    { L"自定义", L"" },
    { L"我的世界 Java · 25565 TCP", L"25565:tcp" },
    { L"我的世界 基岩版 · 19132 UDP", L"19132:udp" },
    { L"泰拉瑞亚 · 7777 TCP", L"7777:tcp" },
    { L"星露谷物语 · 24642 UDP", L"24642:udp" },
    { L"饥荒联机版 · 10999 UDP", L"10999:udp" },
    { L"幻兽帕鲁 · 8211 UDP", L"8211:udp" },
    { L"瓦尔海姆 · 2456-2458 UDP", L"2456:udp,2457:udp,2458:udp" },
};
struct PortSpec { int port; bool udp; };
static std::vector<PortSpec> parse_port_specs(const std::wstring& raw) {
    std::vector<PortSpec> out;
    for (const auto& item : split_items(raw)) {
        size_t c = item.find(L':');
        std::wstring ps = c == std::wstring::npos ? item : item.substr(0, c);
        std::wstring proto = c == std::wstring::npos ? L"tcp" : item.substr(c + 1);
        if (!valid_port(ps)) return {};
        int port = (int)wcstol(ps.c_str(), nullptr, 10);
        bool udp = false;
        if (_wcsicmp(proto.c_str(), L"udp") == 0) udp = true;
        else if (_wcsicmp(proto.c_str(), L"tcp") != 0) return {};
        out.push_back({ port, udp });
        if (out.size() > 16) return {};
    }
    return out;
}

static int g_tab = 0;
static int g_allow_mode = 0, g_p2p_mode = 0, g_fwd_proto = 0;
static bool g_busy_once = false;
static bool g_autoscroll = true;
static bool g_agent_run = false, g_conn_run = false, g_fwd_run = false;
static std::wstring g_agent_hint, g_conn_hint1, g_conn_hint2, g_fwd_hint, g_fp_text = L"本机设备指纹：还没生成（提交一次申请就会生成）";
static HWND g_focus_edit = nullptr;
static int g_hover = 0, g_press = 0;
static int g_rtt_p2p = -1, g_rtt_relay = -1;
static ULONGLONG g_rtt_at = 0;
static HANDLE g_agent_proc = nullptr, g_conn_proc = nullptr, g_fwd_proc = nullptr;

// ───────────────────────── 文本 / 文件小工具 ─────────────────────────

static std::wstring get_text(HWND h) {
    int n = GetWindowTextLengthW(h);
    if (n <= 0) return L"";
    std::wstring s(n + 1, L'\0');
    GetWindowTextW(h, &s[0], n + 1);
    s.resize(n);
    return s;
}

static std::wstring trim(const std::wstring& s) {
    size_t a = 0, b = s.size();
    while (a < b && (s[a] == L' ' || s[a] == L'\t' || s[a] == L'\r' || s[a] == L'\n')) a++;
    while (b > a && (s[b - 1] == L' ' || s[b - 1] == L'\t' || s[b - 1] == L'\r' || s[b - 1] == L'\n')) b--;
    return s.substr(a, b - a);
}

static bool valid_room(const std::wstring& raw) {
    std::wstring s = trim(raw);
    if (s.empty() || s.size() > 32) return false;
    for (wchar_t c : s) {
        bool ok = (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') || (c >= L'0' && c <= L'9') || c == L'_' || c == L'-';
        if (!ok) return false;
    }
    return true;
}

static bool valid_port(const std::wstring& raw) {
    std::wstring s = trim(raw);
    if (s.empty() || s.size() > 5) return false;
    for (wchar_t c : s) if (c < L'0' || c > L'9') return false;
    long v = wcstol(s.c_str(), nullptr, 10);
    return v >= 1 && v <= 65535;
}

static std::vector<std::wstring> split_items(const std::wstring& s) {
    std::vector<std::wstring> out;
    std::wstring cur;
    for (wchar_t c : s) {
        if (c == L',' || c == L'，' || c == L';' || c == L'；' || c == L' ' || c == L'\t' || c == L'\n' || c == L'\r') {
            if (!cur.empty()) { out.push_back(cur); cur.clear(); }
        } else cur.push_back(c);
    }
    if (!cur.empty()) out.push_back(cur);
    return out;
}

static std::string to_utf8(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string s(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], n, nullptr, nullptr);
    return s;
}

static std::wstring from_utf8(const std::string& s) {
    if (s.empty()) return L"";
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    std::wstring w(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &w[0], n);
    return w;
}

static const wchar_t* get_env(const wchar_t* name, const wchar_t* fallback) {
    static std::wstring buf;
    buf.resize(1024);
    DWORD n = GetEnvironmentVariableW(name, &buf[0], 1024);
    if (n == 0 || n >= 1024) return fallback;
    buf.resize(n);
    return buf.c_str();
}

static bool ensure_dir(const std::wstring& dir) {
    std::wstring cur;
    for (size_t i = 0; i < dir.size(); i++) {
        cur.push_back(dir[i]);
        if (dir[i] == L'\\' || dir[i] == L'/') {
            if (cur.size() > 3) CreateDirectoryW(cur.c_str(), nullptr);
        }
    }
    CreateDirectoryW(dir.c_str(), nullptr);
    DWORD a = GetFileAttributesW(dir.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY);
}

static bool file_exists(const std::wstring& path) {
    DWORD a = GetFileAttributesW(path.c_str());
    return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

static bool write_file_bytes(const std::wstring& path, const void* data, size_t len) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    BOOL ok = WriteFile(h, data, (DWORD)len, &written, nullptr);
    CloseHandle(h);
    return ok && written == len;
}

// ───────────────────────── 配置 ─────────────────────────

struct Config {
    std::wstring server = DEFAULT_SERVER;
    std::wstring room, key, contact, label, note;
    std::wstring agent_name = L"nas", allow_extra;
    std::wstring target = L"nas", socks_port = L"1080", http_port = L"8080";
    std::wstring fwd_agent = L"nas", fwd_listen = L"8080", fwd_target = L"127.0.0.1:80";
    std::wstring game_ports, game_host = L"nas";
    int allow_mode = 0, p2p_mode = 0, fwd_proto = 0, game_idx = 0;
};
static Config g_cfg;

static std::wstring config_path() {
    return std::wstring(get_env(L"APPDATA", L".")) + L"\\yunti-desktop\\config.ini";
}

static std::wstring sanitize_line(const std::wstring& s) {
    std::wstring r = s;
    for (auto& c : r) if (c == L'\r' || c == L'\n') c = L' ';
    return r;
}

static void save_config() {
    std::wstring path = config_path();
    size_t p = path.find_last_of(L'\\');
    if (p != std::wstring::npos) ensure_dir(path.substr(0, p));
    std::wstring data;
    auto kv = [&](const wchar_t* k, const std::wstring& v) { data += k; data += L"="; data += sanitize_line(v); data += L"\n"; };
    kv(L"server", g_cfg.server); kv(L"room", g_cfg.room); kv(L"key", g_cfg.key);
    kv(L"contact", g_cfg.contact); kv(L"label", g_cfg.label); kv(L"note", g_cfg.note);
    kv(L"agent_name", g_cfg.agent_name); kv(L"allow_extra", g_cfg.allow_extra);
    kv(L"target", g_cfg.target); kv(L"socks_port", g_cfg.socks_port); kv(L"http_port", g_cfg.http_port);
    kv(L"fwd_agent", g_cfg.fwd_agent); kv(L"fwd_listen", g_cfg.fwd_listen); kv(L"fwd_target", g_cfg.fwd_target);
    kv(L"game_ports", g_cfg.game_ports); kv(L"game_host", g_cfg.game_host);
    kv(L"allow_mode", std::to_wstring(g_cfg.allow_mode)); kv(L"p2p_mode", std::to_wstring(g_cfg.p2p_mode)); kv(L"fwd_proto", std::to_wstring(g_cfg.fwd_proto));
    kv(L"game_idx", std::to_wstring(g_cfg.game_idx));
    std::string u = to_utf8(data);
    write_file_bytes(path, u.data(), u.size());
}

static void load_config() {
    wchar_t host[256] = { 0 };
    DWORD hn = 256;
    GetComputerNameW(host, &hn);
    g_cfg.label = hn ? host : L"我的电脑";
    HANDLE h = CreateFileW(config_path().c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return;
    std::string raw;
    char buf[4096];
    DWORD n = 0;
    while (ReadFile(h, buf, sizeof(buf), &n, nullptr) && n) raw.append(buf, n);
    CloseHandle(h);
    std::wstring text = from_utf8(raw);
    size_t s = 0;
    while (s < text.size()) {
        size_t e = text.find(L'\n', s);
        if (e == std::wstring::npos) e = text.size();
        std::wstring line = text.substr(s, e - s);
        if (!line.empty() && line.back() == L'\r') line.pop_back();
        size_t eq = line.find(L'=');
        if (eq != std::wstring::npos) {
            std::wstring k = line.substr(0, eq), v = line.substr(eq + 1);
            if (k == L"server") g_cfg.server = v;
            else if (k == L"room") g_cfg.room = v;
            else if (k == L"key") g_cfg.key = v;
            else if (k == L"contact") g_cfg.contact = v;
            else if (k == L"label") g_cfg.label = v;
            else if (k == L"note") g_cfg.note = v;
            else if (k == L"agent_name") g_cfg.agent_name = v;
            else if (k == L"allow_extra") g_cfg.allow_extra = v;
            else if (k == L"target") g_cfg.target = v;
            else if (k == L"socks_port") g_cfg.socks_port = v;
            else if (k == L"http_port") g_cfg.http_port = v;
            else if (k == L"fwd_agent") g_cfg.fwd_agent = v;
            else if (k == L"fwd_listen") g_cfg.fwd_listen = v;
            else if (k == L"fwd_target") g_cfg.fwd_target = v;
            else if (k == L"game_ports") g_cfg.game_ports = v;
            else if (k == L"game_host") g_cfg.game_host = v;
            else if (k == L"game_idx") g_cfg.game_idx = (int)wcstol(v.c_str(), nullptr, 10);
            else if (k == L"allow_mode") g_cfg.allow_mode = (int)wcstol(v.c_str(), nullptr, 10);
            else if (k == L"p2p_mode") g_cfg.p2p_mode = (int)wcstol(v.c_str(), nullptr, 10);
            else if (k == L"fwd_proto") g_cfg.fwd_proto = (int)wcstol(v.c_str(), nullptr, 10);
        }
        s = e + 1;
    }
}

static void read_fields_from_ui() {
    g_cfg.server = trim(get_text(g_eServer));
    g_cfg.room = trim(get_text(g_eRoom));
    g_cfg.key = get_text(g_eKey);
    g_cfg.contact = trim(get_text(g_eContact));
    g_cfg.label = trim(get_text(g_eLabel));
    g_cfg.note = trim(get_text(g_eNote));
    g_cfg.agent_name = trim(get_text(g_eAgentName));
    g_cfg.allow_extra = trim(get_text(g_eAllowExtra));
    g_cfg.target = trim(get_text(g_eTarget));
    g_cfg.socks_port = trim(get_text(g_eSocks));
    g_cfg.http_port = trim(get_text(g_eHttp));
    g_cfg.fwd_agent = trim(get_text(g_eFwdAgent));
    g_cfg.fwd_listen = trim(get_text(g_eFwdListen));
    g_cfg.fwd_target = trim(get_text(g_eFwdTarget));
    g_cfg.game_ports = trim(get_text(g_eGamePorts));
    g_cfg.game_host = trim(get_text(g_eGameHost));
    g_cfg.game_idx = g_game_idx;
    g_cfg.allow_mode = g_allow_mode;
    g_cfg.p2p_mode = g_p2p_mode;
    g_cfg.fwd_proto = g_fwd_proto;
}

static void write_fields_to_ui() {
    SetWindowTextW(g_eServer, g_cfg.server.c_str());
    SetWindowTextW(g_eRoom, g_cfg.room.c_str());
    SetWindowTextW(g_eKey, g_cfg.key.c_str());
    SetWindowTextW(g_eContact, g_cfg.contact.c_str());
    SetWindowTextW(g_eLabel, g_cfg.label.c_str());
    SetWindowTextW(g_eNote, g_cfg.note.c_str());
    SetWindowTextW(g_eAgentName, g_cfg.agent_name.c_str());
    SetWindowTextW(g_eAllowExtra, g_cfg.allow_extra.c_str());
    SetWindowTextW(g_eTarget, g_cfg.target.c_str());
    SetWindowTextW(g_eSocks, g_cfg.socks_port.c_str());
    SetWindowTextW(g_eHttp, g_cfg.http_port.c_str());
    SetWindowTextW(g_eFwdAgent, g_cfg.fwd_agent.c_str());
    SetWindowTextW(g_eFwdListen, g_cfg.fwd_listen.c_str());
    SetWindowTextW(g_eFwdTarget, g_cfg.fwd_target.c_str());
    SetWindowTextW(g_eGamePorts, g_cfg.game_ports.c_str());
    SetWindowTextW(g_eGameHost, g_cfg.game_host.c_str());
    g_game_idx = g_cfg.game_idx >= 0 && g_cfg.game_idx < 8 ? g_cfg.game_idx : 0;
    g_allow_mode = g_cfg.allow_mode;
    g_p2p_mode = g_cfg.p2p_mode;
    g_fwd_proto = g_cfg.fwd_proto;
}

// ───────────────────────── 内嵌运行时解压 ─────────────────────────

static bool ensure_runtime() {
    std::wstring dir = std::wstring(get_env(L"LOCALAPPDATA", L".")) + L"\\yunti-desktop\\runtime";
    std::wstring node = dir + L"\\node.exe";
    std::wstring script = dir + L"\\cli\\bin\\yunti.js";
    std::wstring ready = dir + L"\\ready.txt";
    bool ok = false;
    if (file_exists(node) && file_exists(script) && file_exists(ready)) {
        HANDLE h = CreateFileW(ready.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h != INVALID_HANDLE_VALUE) {
            char buf[128] = { 0 };
            DWORD n = 0;
            ReadFile(h, buf, sizeof(buf) - 1, &n, nullptr);
            CloseHandle(h);
            ok = from_utf8(std::string(buf, n)) == RUNTIME_REV;
        }
    }
    if (!ok) {
        ensure_dir(dir);
        HRSRC res = FindResourceW(g_hinst, L"RUNTIME", RT_RCDATA);
        if (!res) return false;
        DWORD size = SizeofResource(g_hinst, res);
        HGLOBAL hg = LoadResource(g_hinst, res);
        const void* data = hg ? LockResource(hg) : nullptr;
        if (!data || size == 0) return false;
        std::wstring zipPath = dir + L"\\runtime.zip";
        if (!write_file_bytes(zipPath, data, size)) return false;
        std::wstring cmd = L"\"C:\\Windows\\System32\\tar.exe\" -xf \"" + zipPath + L"\" -C \"" + dir + L"\"";
        std::vector<wchar_t> cmdbuf(cmd.begin(), cmd.end());
        cmdbuf.push_back(0);
        STARTUPINFOW si{};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE;
        PROCESS_INFORMATION pi{};
        if (CreateProcessW(nullptr, cmdbuf.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
            WaitForSingleObject(pi.hProcess, 120000);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        DeleteFileW(zipPath.c_str());
        if (!file_exists(node) || !file_exists(script)) return false;
        std::string rev = to_utf8(RUNTIME_REV);
        write_file_bytes(ready, rev.data(), rev.size());
    }
    g_runtimeDir = dir;
    return true;
}

// ───────────────────────── 子进程 / 日志 ─────────────────────────

static std::wstring quote_arg(const std::wstring& a) {
    if (!a.empty() && a.find_first_of(L" \t\"") == std::wstring::npos) return a;
    std::wstring r = L"\"";
    for (size_t i = 0; i < a.size();) {
        size_t bs = 0;
        while (i < a.size() && a[i] == L'\\') { bs++; i++; }
        if (i == a.size()) { r.append(bs * 2, L'\\'); break; }
        if (a[i] == L'"') { r.append(bs * 2 + 1, L'\\'); r.push_back(L'"'); i++; }
        else { r.append(bs, L'\\'); r.push_back(a[i]); i++; }
    }
    r.push_back(L'"');
    return r;
}

struct PipeResult { HANDLE hProc = nullptr; HANDLE hOut = nullptr; HANDLE hErr = nullptr; };

static PipeResult spawn_raw(const std::wstring& sub, const std::vector<std::wstring>& args) {
    std::wstring cmd = L"\"" + g_runtimeDir + L"\\node.exe\" \"" + g_runtimeDir + L"\\cli\\bin\\yunti.js\" " + sub;
    for (const auto& a : args) { cmd += L" "; cmd += quote_arg(a); }
    SECURITY_ATTRIBUTES sa{ (DWORD)sizeof(sa), nullptr, TRUE };
    HANDLE outR = nullptr, outW = nullptr, errR = nullptr, errW = nullptr;
    if (!CreatePipe(&outR, &outW, &sa, 0)) return {};
    SetHandleInformation(outR, HANDLE_FLAG_INHERIT, 0);
    if (!CreatePipe(&errR, &errW, &sa, 0)) { CloseHandle(outR); CloseHandle(outW); return {}; }
    SetHandleInformation(errR, HANDLE_FLAG_INHERIT, 0);
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr);
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = nul;
    si.hStdOutput = outW;
    si.hStdError = errW;
    PROCESS_INFORMATION pi{};
    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(0);
    BOOL started = CreateProcessW(nullptr, buf.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
    CloseHandle(outW); CloseHandle(errW);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
    if (!started) { CloseHandle(outR); CloseHandle(errR); return {}; }
    CloseHandle(pi.hThread);
    return { pi.hProcess, outR, errR };
}

struct LogMsg { std::wstring tag; std::wstring line; };

static bool is_noise_w(const std::wstring& w) {
    return w.find(L"NODE_TLS_REJECT_UNAUTHORIZED") != std::wstring::npos || w.find(L"trace-warnings") != std::wstring::npos;
}

static void read_pipe_log(HANDLE h, std::wstring tag) {
    std::string partial;
    char buf[4096];
    DWORD n = 0;
    while (ReadFile(h, buf, sizeof(buf), &n, nullptr) && n) {
        partial.append(buf, n);
        size_t pos;
        while ((pos = partial.find('\n')) != std::string::npos) {
            std::string line = partial.substr(0, pos);
            partial.erase(0, pos + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            std::wstring w = from_utf8(line);
            if (is_noise_w(w)) continue;
            if (g_hwnd) PostMessageW(g_hwnd, WM_APP_LOG, 0, (LPARAM)new LogMsg{ tag, w });
        }
    }
    if (!partial.empty()) {
        std::wstring w = from_utf8(partial);
        if (g_hwnd && !is_noise_w(w)) PostMessageW(g_hwnd, WM_APP_LOG, 0, (LPARAM)new LogMsg{ tag, w });
    }
    CloseHandle(h);
}

static HANDLE spawn_long(const std::wstring& sub, const std::vector<std::wstring>& args, const wchar_t* tag) {
    PipeResult r = spawn_raw(sub, args);
    if (!r.hProc) return nullptr;
    std::wstring t = tag;
    std::thread(read_pipe_log, r.hOut, t).detach();
    std::thread(read_pipe_log, r.hErr, t).detach();
    return r.hProc;
}

static void run_once(const std::wstring& sub, std::vector<std::wstring> args) {
    if (g_busy_once) return;
    g_busy_once = true;
    if (g_hwnd) InvalidateRect(g_hwnd, nullptr, FALSE);
    std::thread([sub, args]() {
        PipeResult r = spawn_raw(sub, args);
        if (!r.hProc) {
            PostMessageW(g_hwnd, WM_APP_ONCE, 0, (LPARAM)new std::wstring(L"启动失败：无法创建进程"));
            return;
        }
        std::mutex m;
        std::string out;
        auto reader = [&](HANDLE h) {
            char buf[4096];
            DWORD n = 0;
            while (ReadFile(h, buf, sizeof(buf), &n, nullptr) && n) {
                std::lock_guard<std::mutex> lk(m);
                out.append(buf, n);
            }
            CloseHandle(h);
        };
        std::thread t1(reader, r.hOut), t2(reader, r.hErr);
        WaitForSingleObject(r.hProc, 60000);
        CloseHandle(r.hProc);
        t1.join();
        t2.join();
        std::wstring text = from_utf8(out);
        std::wstring clean;
        size_t s = 0;
        while (s <= text.size()) {
            size_t e = text.find(L'\n', s);
            if (e == std::wstring::npos) e = text.size();
            std::wstring line = text.substr(s, e - s);
            if (!line.empty() && line.back() == L'\r') line.pop_back();
            if (!line.empty() && !is_noise_w(line)) { clean += line; clean += L"\r\n"; }
            if (e == text.size()) break;
            s = e + 1;
        }
        clean = trim(clean);
        PostMessageW(g_hwnd, WM_APP_ONCE, 0, (LPARAM)new std::wstring(clean));
    }).detach();
}

static bool proc_alive(HANDLE& h, const wchar_t* tag) {
    if (!h) return false;
    if (WaitForSingleObject(h, 0) == WAIT_TIMEOUT) return true;
    DWORD code = 0;
    GetExitCodeProcess(h, &code);
    CloseHandle(h);
    h = nullptr;
    std::wstring msg = std::wstring(L"[") + tag + L"] 进程已退出（代码 " + std::to_wstring((int)code) + L"）";
    if (g_hwnd) PostMessageW(g_hwnd, WM_APP_LOG, 0, (LPARAM)new LogMsg{ L"", msg });
    return false;
}

static void stop_proc(HANDLE& h, const wchar_t* tag) {
    if (!h) return;
    TerminateProcess(h, 0);
    WaitForSingleObject(h, 3000);
    CloseHandle(h);
    h = nullptr;
    if (g_hwnd) PostMessageW(g_hwnd, WM_APP_LOG, 0, (LPARAM)new LogMsg{ std::wstring(tag), L"已停止" });
}

static void append_log(const std::wstring& line) {
    if (!g_eLog) return;
    int len = GetWindowTextLengthW(g_eLog);
    if (len > 160000) { SetWindowTextW(g_eLog, L""); len = 0; }
    std::wstring s = line + L"\r\n";
    SendMessageW(g_eLog, EM_SETSEL, len, len);
    SendMessageW(g_eLog, EM_REPLACESEL, FALSE, (LPARAM)s.c_str());
    if (g_autoscroll) SendMessageW(g_eLog, EM_SCROLLCARET, 0, 0);
}

// ───────────────────────── 界面状态计算 ─────────────────────────

static void check_game_procs();

static bool running_now() {
    g_agent_run = proc_alive(g_agent_proc, L"跳板");
    g_conn_run = proc_alive(g_conn_proc, L"代理");
    g_fwd_run = proc_alive(g_fwd_proc, L"转发");
    check_game_procs();
    return false;
}

static void compute_hints() {
    std::wstring an = trim(get_text(g_eAgentName));
    g_agent_hint = L"外面的人这样连你：③ 访问代理里「目标名字」填「" + an + L"」";
    if (g_conn_run) {
        std::wstring socks = trim(get_text(g_eSocks)), http = trim(get_text(g_eHttp));
        g_conn_hint1 = L"SOCKS5 代理：127.0.0.1:" + socks + L"    HTTP 代理：" + (http.empty() ? L"没开" : L"127.0.0.1:" + http);
        g_conn_hint2 = L"把这些填到浏览器 / 系统代理设置里。命令行试：curl --socks5-hostname 127.0.0.1:" + socks + L" http://demo:80/";
    } else {
        g_conn_hint1 = L"目标名字填 demo 可以用内置测试地址试通不通；填对方的电脑名就是走真实的 agent。";
        g_conn_hint2 = L"";
    }
    if (g_fwd_run) {
        g_fwd_hint = L"现在访问 127.0.0.1:" + trim(get_text(g_eFwdListen)) + L" 就等于访问「" + trim(get_text(g_eFwdAgent)) + L"」那边的 " + trim(get_text(g_eFwdTarget)) + L"（" + (g_fwd_proto == 1 ? L"UDP" : L"TCP") + L"）";
    } else {
        g_fwd_hint = L"";
    }
    // ⑤ 游戏联机
    std::wstring gh = trim(get_text(g_eGameHost));
    if (g_game_run) {
        auto specs = parse_port_specs(get_text(g_eGamePorts));
        std::wstring plist;
        for (size_t i = 0; i < specs.size(); i++) {
            if (i) plist += L"、";
            plist += L"127.0.0.1:" + std::to_wstring(specs[i].port) + (specs[i].udp ? L"（UDP）" : L"（TCP）");
        }
        g_game_hint1 = L"已连上房主「" + gh + L"」：在游戏里选「直接连接」，填 " + plist;
        g_game_hint2 = L"每个端口都在后台跑着一条转发；要停就点「停止联机」。";
    } else if (g_agent_run) {
        g_game_hint1 = L"房间已开放：你的名字「" + an + L"」，朋友在「游戏联机」页选同一个游戏、名字填「" + an + L"」点加入。";
        g_game_hint2 = L"朋友连上后在游戏里直接连接 127.0.0.1:<游戏端口>。";
    } else {
        g_game_hint1 = L"";
        g_game_hint2 = L"";
    }
}

static bool enabled_of(int id) {
    bool room_ok = valid_room(get_text(g_eRoom));
    switch (id) {
    case ID_APPLY: return !g_busy_once && room_ok && !trim(get_text(g_eContact)).empty();
    case ID_STATUS: return !g_busy_once;
    case ID_ADMIN: return true;
    case ID_CLEAR: case ID_AUTO: return true;
    case ID_AGENT_BTN: return g_agent_run || (room_ok && !trim(get_text(g_eAgentName)).empty());
    case ID_CONN_BTN: return g_conn_run || (room_ok && !trim(get_text(g_eTarget)).empty() && valid_port(get_text(g_eSocks)) && (trim(get_text(g_eHttp)).empty() || valid_port(get_text(g_eHttp))));
    case ID_FWD_BTN: return g_fwd_run || (room_ok && !trim(get_text(g_eFwdAgent)).empty() && valid_port(get_text(g_eFwdListen)) && trim(get_text(g_eFwdTarget)).find(L':') != std::wstring::npos);
    case ID_GAME_HOST: return g_agent_run || (room_ok && !trim(get_text(g_eAgentName)).empty());
    case ID_GAME_JOIN: return g_game_run || (room_ok && !trim(get_text(g_eGameHost)).empty() && !parse_port_specs(get_text(g_eGamePorts)).empty());
    default: return true;
    }
}

static void update_enabled() {
    for (auto& h : g_hots) h.enabled = enabled_of(h.id);
}

static void place(HWND h, const R& r) {
    MoveWindow(h, r.x, r.y, r.w, r.h, TRUE);
}

static void layout(HWND hwnd) {
    RECT rc;
    GetClientRect(hwnd, &rc);
    int cw = rc.right, ch = rc.bottom;

    // 头部
    g_rServer = { cw - S(320), S(16), S(296), S(32) };
    g_rRoom = { S(84), S(58), S(170), S(32) };
    g_rKey = { S(344), S(58), S(132), S(32) };

    // 标签
    int tw[5] = { 136, 98, 116, 116, 108 };
    int tx = S(20);
    for (int i = 0; i < 5; i++) {
        g_rTab[i] = { tx, S(104), S(tw[i]), S(34) };
        tx += S(tw[i]) + S(8);
    }

    // 卡片
    int logH = S(180);
    g_rLogCard = { S(20), ch - S(14) - logH, cw - S(40), logH };
    g_rCard = { S(20), S(148), cw - S(40), g_rLogCard.y - S(12) - S(148) };

    int cx = g_rCard.x + S(24), cy = g_rCard.y + S(18);
    int cardW = g_rCard.w;

    // ① 申请
    g_rAdmin = { g_rCard.x + g_rCard.w - S(24) - S(120), cy + S(2), S(120), S(30) };
    g_rContact = { cx + S(128), cy + S(96), S(340), S(32) };
    g_rLabel = { cx + S(128), cy + S(132), S(340), S(32) };
    g_rNote = { cx + S(128), cy + S(168), S(560), S(32) };
    g_rApply = { cx + S(128), cy + S(212), S(110), S(36) };
    g_rStatus = { cx + S(250), cy + S(212), S(96), S(36) };
    g_rResult = { cx, cy + S(280), cardW - S(48), S(96) };

    // ② 跳板
    g_rAgentName = { cx + S(128), cy + S(100), S(220), S(32) };
    {
        int widths[3] = { 150, 140, 140 };
        int x = cx + S(128);
        for (int i = 0; i < 3; i++) { g_rAllow[i] = { x, cy + S(142), S(widths[i]), S(32) }; x += S(widths[i]) + S(8); }
    }
    g_rAllowExtra = { cx + S(128), cy + S(184), S(440), S(32) };
    g_rAgentBtn = { cx + S(128), cy + S(256), S(104), S(36) };

    // ③ 代理
    g_rTarget = { cx + S(128), cy + S(100), S(220), S(32) };
    g_rSocks = { cx + S(128), cy + S(142), S(84), S(32) };
    g_rHttp = { cx + S(332), cy + S(142), S(84), S(32) };
    {
        int widths[3] = { 128, 98, 98 };
        int x = cx + S(128);
        for (int i = 0; i < 3; i++) { g_rP2P[i] = { x, cy + S(184), S(widths[i]), S(32) }; x += S(widths[i]) + S(8); }
    }
    g_rConnBtn = { cx + S(128), cy + S(228), S(112), S(36) };

    // ④ 转发
    g_rFwdAgent = { cx + S(128), cy + S(100), S(220), S(32) };
    g_rFwdListen = { cx + S(128), cy + S(142), S(84), S(32) };
    g_rFwdTarget = { cx + S(332), cy + S(142), S(230), S(32) };
    g_rProto[0] = { cx + S(128), cy + S(184), S(78), S(32) };
    g_rProto[1] = { cx + S(214), cy + S(184), S(78), S(32) };
    g_rFwdBtn = { cx + S(128), cy + S(228), S(112), S(36) };

    // ⑤ 游戏联机
    for (int i = 0; i < 8; i++) {
        int col = i % 4, row = i / 4;
        g_rGameChip[i] = { cx + col * S(226), cy + S(94 + row * 36), S(220), S(30) };
    }
    g_rGamePorts = { cx + S(128), cy + S(172), S(400), S(32) };
    g_rGameHost = { cx + S(128), cy + S(210), S(220), S(32) };
    g_rGameHostBtn = { cx + S(128), cy + S(254), S(180), S(36) };
    g_rGameJoinBtn = { cx + S(322), cy + S(254), S(150), S(36) };

    // 日志
    g_rClear = { g_rLogCard.x + g_rLogCard.w - S(16) - S(70), g_rLogCard.y + S(10), S(70), S(28) };
    g_rAuto = { g_rLogCard.x + S(64), g_rLogCard.y + S(12), S(130), S(24) };
    g_rLog = { g_rLogCard.x + S(16), g_rLogCard.y + S(44), g_rLogCard.w - S(32), g_rLogCard.h - S(44) - S(14) };

    place(g_eServer, g_rServer);
    place(g_eRoom, g_rRoom);
    place(g_eKey, g_rKey);
    place(g_eContact, g_rContact);
    place(g_eLabel, g_rLabel);
    place(g_eNote, g_rNote);
    place(g_eResult, g_rResult);
    place(g_eAgentName, g_rAgentName);
    place(g_eAllowExtra, g_rAllowExtra);
    place(g_eTarget, g_rTarget);
    place(g_eSocks, g_rSocks);
    place(g_eHttp, g_rHttp);
    place(g_eFwdAgent, g_rFwdAgent);
    place(g_eFwdListen, g_rFwdListen);
    place(g_eFwdTarget, g_rFwdTarget);
    place(g_eGamePorts, g_rGamePorts);
    place(g_eGameHost, g_rGameHost);
    place(g_eLog, g_rLog);

    g_hots.clear();
    for (int i = 0; i < 5; i++) g_hots.push_back({ ID_TAB0 + i, g_rTab[i], true, -1 });
    g_hots.push_back({ ID_ADMIN, g_rAdmin, true, 0 });
    g_hots.push_back({ ID_APPLY, g_rApply, true, 0 });
    g_hots.push_back({ ID_STATUS, g_rStatus, true, 0 });
    for (int i = 0; i < 3; i++) g_hots.push_back({ ID_ALLOW0 + i, g_rAllow[i], true, 1 });
    g_hots.push_back({ ID_AGENT_BTN, g_rAgentBtn, true, 1 });
    for (int i = 0; i < 3; i++) g_hots.push_back({ ID_P2P0 + i, g_rP2P[i], true, 2 });
    g_hots.push_back({ ID_CONN_BTN, g_rConnBtn, true, 2 });
    g_hots.push_back({ ID_PROTO0, g_rProto[0], true, 3 });
    g_hots.push_back({ ID_PROTO0 + 1, g_rProto[1], true, 3 });
    g_hots.push_back({ ID_FWD_BTN, g_rFwdBtn, true, 3 });
    for (int i = 0; i < 8; i++) g_hots.push_back({ ID_GAME_CHIP0 + i, g_rGameChip[i], true, 4 });
    g_hots.push_back({ ID_GAME_HOST, g_rGameHostBtn, true, 4 });
    g_hots.push_back({ ID_GAME_JOIN, g_rGameJoinBtn, true, 4 });
    g_hots.push_back({ ID_CLEAR, g_rClear, true, -1 });
    g_hots.push_back({ ID_AUTO, g_rAuto, true, -1 });
    update_enabled();
}

static void show_tab(int tab) {
    g_tab = tab;
    ShowWindow(g_eContact, tab == 0 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eLabel, tab == 0 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eNote, tab == 0 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eResult, tab == 0 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eAgentName, tab == 1 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eAllowExtra, tab == 1 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eTarget, tab == 2 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eSocks, tab == 2 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eHttp, tab == 2 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eFwdAgent, tab == 3 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eFwdListen, tab == 3 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eFwdTarget, tab == 3 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eGamePorts, tab == 4 ? SW_SHOW : SW_HIDE);
    ShowWindow(g_eGameHost, tab == 4 ? SW_SHOW : SW_HIDE);
}

static Hot* hot_at(int x, int y) {
    for (auto& h : g_hots) {
        if (h.tab != -1 && h.tab != g_tab) continue; // 只认当前标签页的控件
        if (x >= h.r.x && x < h.r.x + h.r.w && y >= h.r.y && y < h.r.y + h.r.h) return &h;
    }
    return nullptr;
}

static const Hot* hot_by_id(int id) {
    for (auto& h : g_hots) if (h.id == id) return &h;
    return nullptr;
}

// ───────────────────────── GDI+ 绘制 ─────────────────────────

static void add_round(Gdiplus::GraphicsPath& p, float x, float y, float w, float h, float r) {
    if (r * 2 > w) r = w / 2;
    if (r * 2 > h) r = h / 2;
    p.AddArc(x, y, r * 2, r * 2, 180, 90);
    p.AddArc(x + w - r * 2, y, r * 2, r * 2, 270, 90);
    p.AddArc(x + w - r * 2, y + h - r * 2, r * 2, r * 2, 0, 90);
    p.AddArc(x, y + h - r * 2, r * 2, r * 2, 90, 90);
    p.CloseFigure();
}

static void fill_round(Gdiplus::Graphics& g, float x, float y, float w, float h, float r, const Gdiplus::Color& c) {
    Gdiplus::GraphicsPath p;
    add_round(p, x, y, w, h, r);
    Gdiplus::SolidBrush b(c);
    g.FillPath(&b, &p);
}

static void stroke_round(Gdiplus::Graphics& g, float x, float y, float w, float h, float r, const Gdiplus::Color& c, float sw = 1.0f) {
    Gdiplus::GraphicsPath p;
    add_round(p, x, y, w, h, r);
    Gdiplus::Pen pen(c, sw);
    g.DrawPath(&pen, &p);
}

// align: 0 左, 1 中, 2 右；valign: 0 上, 1 中, 2 下
static void draw_text(Gdiplus::Graphics& g, const std::wstring& s, Gdiplus::Font* f, const Gdiplus::Color& c, float x, float y, float w, float h, int align = 0, int valign = 1, bool wrap = false) {
    if (s.empty()) return;
    Gdiplus::StringFormat fmt;
    fmt.SetAlignment(align == 1 ? Gdiplus::StringAlignmentCenter : (align == 2 ? Gdiplus::StringAlignmentFar : Gdiplus::StringAlignmentNear));
    fmt.SetLineAlignment(valign == 0 ? Gdiplus::StringAlignmentNear : (valign == 2 ? Gdiplus::StringAlignmentFar : Gdiplus::StringAlignmentCenter));
    if (!wrap) {
        fmt.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
        fmt.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
    }
    Gdiplus::SolidBrush b(c);
    g.DrawString(s.c_str(), (INT)s.size(), f, Gdiplus::RectF(x, y, w, h), &fmt, &b);
}

static void paint_button(Gdiplus::Graphics& g, const R& r, const std::wstring& label, int kind, bool enabled, bool hover) {
    float rad = r.h / 2.0f;
    if (kind == 0) { // primary
        Gdiplus::Color bg = !enabled ? COL_DISABLED_BG : (hover ? COL_PINE_DARK : COL_PINE);
        fill_round(g, (float)r.x, (float)r.y, (float)r.w, (float)r.h, rad, bg);
        draw_text(g, label, gF_btnBold, enabled ? COL_WHITE : C(0xf3, 0xf2, 0xec), (float)r.x, (float)r.y, (float)r.w, (float)r.h, 1, 1);
    } else if (kind == 1) { // secondary
        Gdiplus::Color bg = !enabled ? C(0xf1, 0xee, 0xe3) : (hover ? COL_PINE_SOFT : COL_SURFACE);
        fill_round(g, (float)r.x, (float)r.y, (float)r.w, (float)r.h, rad, bg);
        stroke_round(g, (float)r.x + 0.5f, (float)r.y + 0.5f, (float)r.w - 1.0f, (float)r.h - 1.0f, rad, hover && enabled ? COL_PINE : COL_LINE_STRONG, 1.0f);
        draw_text(g, label, gF_btn, enabled ? COL_INK : COL_MUTED, (float)r.x, (float)r.y, (float)r.w, (float)r.h, 1, 1);
    } else { // link-ish small
        draw_text(g, label, gF_small, hover ? COL_PINE_DARK : COL_PINE, (float)r.x, (float)r.y, (float)r.w, (float)r.h, 1, 1);
    }
}

static void paint_seg(Gdiplus::Graphics& g, const R& r, const std::wstring& label, bool active, bool hover, bool enabled) {
    float rad = r.h / 2.0f;
    if (active) {
        fill_round(g, (float)r.x, (float)r.y, (float)r.w, (float)r.h, rad, COL_PINE_SOFT);
        stroke_round(g, (float)r.x + 0.5f, (float)r.y + 0.5f, (float)r.w - 1.0f, (float)r.h - 1.0f, rad, COL_PINE, 1.3f);
        draw_text(g, label, gF_btnBold, COL_PINE_DARK, (float)r.x, (float)r.y, (float)r.w, (float)r.h, 1, 1);
    } else {
        if (hover && enabled) fill_round(g, (float)r.x, (float)r.y, (float)r.w, (float)r.h, rad, COL_PINE_SOFT);
        else stroke_round(g, (float)r.x + 0.5f, (float)r.y + 0.5f, (float)r.w - 1.0f, (float)r.h - 1.0f, rad, COL_LINE, 1.0f);
        draw_text(g, label, gF_btn, enabled ? COL_INK2 : COL_MUTED, (float)r.x, (float)r.y, (float)r.w, (float)r.h, 1, 1);
    }
}

static void paint_edit_frame(Gdiplus::Graphics& g, const R& r, bool visible) {
    if (!visible) return;
    stroke_round(g, (float)r.x - 3.0f, (float)r.y - 3.0f, (float)r.w + 6.0f, (float)r.h + 6.0f, S(9), COL_LINE_STRONG, 1.0f);
}

static void paint_all(Gdiplus::Graphics& g, int cw, int ch) {
    g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
    g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
    {
        Gdiplus::SolidBrush paper(COL_PAPER);
        g.FillRectangle(&paper, 0, 0, cw, ch);
    }

    auto hover_is = [&](int id) { return g_hover == id; };

    // ── 头部 ──
    fill_round(g, (float)S(20), (float)S(14), (float)S(36), (float)S(36), (float)S(9), COL_PINE);
    draw_text(g, L"梯", gF_seal, COL_PAPER, (float)S(20), (float)S(14), (float)S(36), (float)S(36), 1, 1);
    draw_text(g, L"云梯", gF_logo, COL_INK, (float)S(66), (float)S(12), (float)S(112), (float)S(36), 0, 1);
    draw_text(g, std::wstring(L"桌面版 v") + APP_VERSION, gF_small, COL_MUTED, (float)S(132), (float)S(24), (float)S(150), (float)S(22), 0, 1);
    draw_text(g, L"服务器", gF_small, COL_MUTED, (float)(g_rServer.x - S(58)), (float)S(16), (float)S(52), (float)S(32), 2, 1);

    draw_text(g, L"房间名", gF_bold, COL_INK, (float)S(20), (float)S(58), (float)S(60), (float)S(32), 0, 1);
    draw_text(g, L"房间口令", gF_bold, COL_INK, (float)S(262), (float)S(58), (float)S(76), (float)S(32), 0, 1);
    draw_text(g, L"房间名 + 口令就是门禁，两台电脑要填一样", gF_small, COL_MUTED, (float)S(486), (float)S(58), (float)S(430), (float)S(32), 0, 1);

    // 标签胶囊
    const wchar_t* tabLabels[5] = { L"① 申请与状态", L"② 当跳板", L"③ 访问代理", L"④ 端口转发", L"⑤ 游戏联机" };
    for (int i = 0; i < 5; i++) {
        const R& r = g_rTab[i];
        if (g_tab == i) {
            fill_round(g, (float)r.x, (float)r.y, (float)r.w, (float)r.h, r.h / 2.0f, COL_PINE);
            draw_text(g, tabLabels[i], gF_btnBold, COL_WHITE, (float)r.x, (float)r.y, (float)r.w, (float)r.h, 1, 1);
        } else {
            if (g_hover == ID_TAB0 + i) fill_round(g, (float)r.x, (float)r.y, (float)r.w, (float)r.h, r.h / 2.0f, COL_PINE_SOFT);
            draw_text(g, tabLabels[i], gF_btn, COL_INK2, (float)r.x, (float)r.y, (float)r.w, (float)r.h, 1, 1);
        }
    }

    // 延迟徽标（从子进程的 [延迟] 日志行解析，两端都在测：P2P 直连 与 Cloudflare 中继）
    {
        bool fresh = g_rtt_at && (GetTickCount64() - g_rtt_at < 15000) && (g_rtt_p2p > 0 || g_rtt_relay > 0);
        std::wstring txt = L"延迟  ";
        if (fresh) {
            bool first = true;
            if (g_rtt_p2p > 0) { txt += L"P2P " + std::to_wstring(g_rtt_p2p) + L"ms"; first = false; }
            if (g_rtt_relay > 0) { if (!first) txt += L" · "; txt += L"中继 " + std::to_wstring(g_rtt_relay) + L"ms"; }
        } else {
            txt += L"—";
        }
        draw_text(g, txt, gF_bold, fresh ? COL_PINE : COL_MUTED, (float)(g_rCard.x + g_rCard.w - S(340)), (float)S(104), (float)S(340), (float)S(34), 2, 1);
    }

    // ── 内容卡片 ──
    fill_round(g, (float)g_rCard.x, (float)g_rCard.y, (float)g_rCard.w, (float)g_rCard.h, (float)S(20), COL_SURFACE);
    stroke_round(g, (float)g_rCard.x + 0.5f, (float)g_rCard.y + 0.5f, (float)g_rCard.w - 1.0f, (float)g_rCard.h - 1.0f, (float)S(20), COL_LINE, 1.0f);

    int cx = g_rCard.x + S(24), cy = g_rCard.y + S(18);
    float fx = (float)cx, fy = (float)cy;

    if (g_tab == 0) {
        draw_text(g, L"第一步：申请这台电脑", gF_title, COL_INK, fx, fy, (float)S(520), (float)S(30), 0, 1);
        {
            bool hv = hover_is(ID_ADMIN);
            const R& r = g_rAdmin;
            paint_button(g, r, L"打开管理面板", 1, true, hv);
        }
        draw_text(g, L"每台电脑第一次用要先申请。填好联系方式点「提交申请」，等管理员在管理面板点通过后，这台电脑才能用。", gF_body, COL_INK2, fx, fy + S(40), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        draw_text(g, L"授权绑定这台电脑的设备指纹（~/.yunti/identity.json），删掉它要重新申请。", gF_small, COL_MUTED, fx, fy + S(64), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        draw_text(g, L"联系方式 / 邮箱 *", gF_body, COL_INK2, fx, fy + S(96), (float)S(124), (float)S(32), 0, 1);
        draw_text(g, L"设备昵称", gF_body, COL_INK2, fx, fy + S(132), (float)S(110), (float)S(32), 0, 1);
        draw_text(g, L"用途留言", gF_body, COL_INK2, fx, fy + S(168), (float)S(110), (float)S(32), 0, 1);
        paint_button(g, g_rApply, L"提交申请", 0, enabled_of(ID_APPLY), hover_is(ID_APPLY));
        paint_button(g, g_rStatus, L"查看状态", 1, enabled_of(ID_STATUS), hover_is(ID_STATUS));
        if (g_busy_once) draw_text(g, L"处理中…", gF_small, COL_MUTED, (float)(g_rStatus.x + g_rStatus.w + S(14)), (float)g_rStatus.y, (float)S(200), (float)g_rStatus.h, 0, 1);
        draw_text(g, L"申请结果 / 状态", gF_small, COL_MUTED, fx, fy + S(260), (float)S(240), (float)S(20), 0, 1);
        draw_text(g, g_fp_text, gF_small, COL_MUTED, fx, fy + S(382), (float)S(760), (float)S(22), 0, 1);
    } else if (g_tab == 1) {
        draw_text(g, L"当跳板：让外面的人连进这台电脑", gF_title, COL_INK, fx, fy, (float)S(560), (float)S(30), 0, 1);
        draw_text(g, L"启动后，这台电脑会主动连到服务器（不需要公网 IP）。另一头的人用同样的房间和口令，填你的名字，就能经这里访问被允许的地址。", gF_body, COL_INK2, fx, fy + S(40), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        draw_text(g, L"默认只允许访问这台电脑自己的 127.0.0.1（比如本机的 SSH、网页服务）；要连局域网或任意地址，自己选下面的范围。", gF_small, COL_MUTED, fx, fy + S(64), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        draw_text(g, L"这台电脑的名字", gF_body, COL_INK2, fx, fy + S(100), (float)S(110), (float)S(32), 0, 1);
        draw_text(g, L"允许访问", gF_body, COL_INK2, fx, fy + S(142), (float)S(110), (float)S(32), 0, 1);
        const wchar_t* al[3] = { L"仅本机（推荐）", L"本机 + 局域网", L"任意地址（慎用）" };
        for (int i = 0; i < 3; i++) paint_seg(g, g_rAllow[i], al[i], g_allow_mode == i, hover_is(ID_ALLOW0 + i), true);
        draw_text(g, L"额外放行", gF_body, COL_INK2, fx, fy + S(184), (float)S(110), (float)S(32), 0, 1);
        draw_text(g, L"host:port 或 host:*，多个用逗号隔开（可空）", gF_small, COL_MUTED, (float)(g_rAllowExtra.x), fy + S(220), (float)S(520), (float)S(20), 0, 1);
        {
            bool running = g_agent_run;
            paint_button(g, g_rAgentBtn, running ? L"停止" : L"启动", running ? 1 : 0, enabled_of(ID_AGENT_BTN), hover_is(ID_AGENT_BTN));
            if (running) draw_text(g, L"● 运行中", gF_bold, COL_OK, (float)(g_rAgentBtn.x + g_rAgentBtn.w + S(14)), (float)g_rAgentBtn.y, (float)S(160), (float)g_rAgentBtn.h, 0, 1);
            draw_text(g, g_agent_hint, gF_small, COL_MUTED, (float)(g_rAgentBtn.x), fy + S(304), (float)S(760), (float)S(22), 0, 1);
        }
        if (g_allow_mode == 2) draw_text(g, L"「任意地址」等于把这台电脑变成出口节点，房间里被授权的人都能借它上网，想清楚再开。", gF_small, COL_WARN, fx, fy + S(332), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
    } else if (g_tab == 2) {
        draw_text(g, L"访问代理：在本机开 SOCKS5 / HTTP 代理", gF_title, COL_INK, fx, fy, (float)S(620), (float)S(30), 0, 1);
        draw_text(g, L"在这台电脑上开一个代理端口，流量通过对面那台主机走出去。目标名字填对方的电脑名，或者填 demo 用内置测试地址试试。", gF_body, COL_INK2, fx, fy + S(40), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        draw_text(g, L"目标名字", gF_body, COL_INK2, fx, fy + S(100), (float)S(110), (float)S(32), 0, 1);
        draw_text(g, L"对方电脑的名字，或 demo", gF_small, COL_MUTED, (float)(g_rTarget.x + g_rTarget.w + S(12)), fy + S(100), (float)S(300), (float)S(32), 0, 1);
        draw_text(g, L"SOCKS5 端口", gF_body, COL_INK2, fx, fy + S(142), (float)S(110), (float)S(32), 0, 1);
        draw_text(g, L"HTTP 代理端口", gF_body, COL_INK2, fx + S(222), fy + S(142), (float)S(104), (float)S(32), 0, 1);
        draw_text(g, L"空着就不开 HTTP 代理", gF_small, COL_MUTED, (float)(g_rHttp.x + g_rHttp.w + S(12)), fy + S(142), (float)S(260), (float)S(32), 0, 1);
        draw_text(g, L"P2P 方式", gF_body, COL_INK2, fx, fy + S(184), (float)S(110), (float)S(32), 0, 1);
        const wchar_t* p2p[3] = { L"自动（推荐）", L"只走中继", L"只走 P2P" };
        for (int i = 0; i < 3; i++) paint_seg(g, g_rP2P[i], p2p[i], g_p2p_mode == i, hover_is(ID_P2P0 + i), true);
        {
            bool running = g_conn_run;
            paint_button(g, g_rConnBtn, running ? L"停止" : L"启动代理", running ? 1 : 0, enabled_of(ID_CONN_BTN), hover_is(ID_CONN_BTN));
            if (running) draw_text(g, L"● 运行中", gF_bold, COL_OK, (float)(g_rConnBtn.x + g_rConnBtn.w + S(14)), (float)g_rConnBtn.y, (float)S(140), (float)g_rConnBtn.h, 0, 1);
            draw_text(g, g_conn_hint1, running ? gF_bold : gF_small, running ? COL_PINE : COL_MUTED, (float)(g_rConnBtn.x), fy + S(274), (float)(g_rCard.w - S(48) - S(116)), (float)S(22), 0, 1);
            draw_text(g, g_conn_hint2, gF_small, COL_MUTED, (float)(g_rConnBtn.x), fy + S(300), (float)(g_rCard.w - S(48) - S(116)), (float)S(22), 0, 1);
        }
    } else if (g_tab == 3) {
        draw_text(g, L"端口转发：本地一个端口 ↔ 对面主机的一个地址", gF_title, COL_INK, fx, fy, (float)S(700), (float)S(30), 0, 1);
        draw_text(g, L"不想开代理的话用这个：访问本机 127.0.0.1 的某个端口，就等于访问对面那台电脑（agent）眼中的目标地址。", gF_body, COL_INK2, fx, fy + S(40), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        draw_text(g, L"目标名字", gF_body, COL_INK2, fx, fy + S(100), (float)S(110), (float)S(32), 0, 1);
        draw_text(g, L"本地端口", gF_body, COL_INK2, fx, fy + S(142), (float)S(110), (float)S(32), 0, 1);
        draw_text(g, L"对面目标地址", gF_body, COL_INK2, fx + S(222), fy + S(142), (float)S(104), (float)S(32), 0, 1);
        draw_text(g, L"比如 127.0.0.1:80 或 demo:80", gF_small, COL_MUTED, (float)(g_rFwdTarget.x + g_rFwdTarget.w + S(12)), fy + S(142), (float)S(300), (float)S(32), 0, 1);
        draw_text(g, L"协议", gF_body, COL_INK2, fx, fy + S(184), (float)S(110), (float)S(32), 0, 1);
        paint_seg(g, g_rProto[0], L"TCP", g_fwd_proto == 0, hover_is(ID_PROTO0), true);
        paint_seg(g, g_rProto[1], L"UDP", g_fwd_proto == 1, hover_is(ID_PROTO0 + 1), true);
        {
            bool running = g_fwd_run;
            paint_button(g, g_rFwdBtn, running ? L"停止" : L"启动转发", running ? 1 : 0, enabled_of(ID_FWD_BTN), hover_is(ID_FWD_BTN));
            if (running) draw_text(g, L"● 运行中", gF_bold, COL_OK, (float)(g_rFwdBtn.x + g_rFwdBtn.w + S(14)), (float)g_rFwdBtn.y, (float)S(140), (float)g_rFwdBtn.h, 0, 1);
            draw_text(g, g_fwd_hint, gF_bold, COL_PINE, (float)(g_rFwdBtn.x), fy + S(274), (float)(g_rCard.w - S(48) - S(116)), (float)S(22), 0, 1);
        }
    } else {
        draw_text(g, L"游戏联机：让朋友连进你的游戏房间", gF_title, COL_INK, fx, fy, (float)S(600), (float)S(30), 0, 1);
        draw_text(g, L"房主：先在游戏里开好房间，点「我是房主 · 开放房间」；朋友：选同一个游戏、填房主名字点「我是朋友 · 加入」，然后在游戏里「直接连接」填 127.0.0.1 和下面的端口。", gF_body, COL_INK2, fx, fy + S(38), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        draw_text(g, L"适合支持直接填 IP 联机的游戏；靠局域网广播自动刷房间的暂时不支持。", gF_small, COL_MUTED, fx, fy + S(62), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        for (int i = 0; i < 8; i++) paint_seg(g, g_rGameChip[i], GAME_PRESETS[i].name, g_game_idx == i, hover_is(ID_GAME_CHIP0 + i), true);
        draw_text(g, L"游戏端口", gF_body, COL_INK2, fx, fy + S(172), (float)S(124), (float)S(32), 0, 1);
        draw_text(g, L"端口:协议，多个用逗号隔开（如 25565:tcp,19132:udp）", gF_small, COL_MUTED, (float)(g_rGamePorts.x + g_rGamePorts.w + S(12)), fy + S(172), (float)S(360), (float)S(32), 0, 1);
        draw_text(g, L"房主名字", gF_body, COL_INK2, fx, fy + S(210), (float)S(124), (float)S(32), 0, 1);
        draw_text(g, L"= 房主那台电脑在 ② 里的名字", gF_small, COL_MUTED, (float)(g_rGameHost.x + g_rGameHost.w + S(12)), fy + S(210), (float)S(360), (float)S(32), 0, 1);
        {
            std::wstring an = trim(get_text(g_eAgentName));
            paint_button(g, g_rGameHostBtn, g_agent_run ? L"我是房主 · 关闭房间" : L"我是房主 · 开放房间", g_agent_run ? 1 : 0, enabled_of(ID_GAME_HOST), hover_is(ID_GAME_HOST));
            paint_button(g, g_rGameJoinBtn, g_game_run ? L"停止联机" : L"我是朋友 · 加入", g_game_run ? 1 : 0, enabled_of(ID_GAME_JOIN), hover_is(ID_GAME_JOIN));
            float sx = (float)(g_rGameJoinBtn.x + g_rGameJoinBtn.w + S(14));
            if (g_agent_run) draw_text(g, L"● 房间开着（名字「" + an + L"」）", gF_bold, COL_OK, sx, (float)g_rGameHostBtn.y, (float)S(320), (float)g_rGameHostBtn.h, 0, 1);
            else if (g_game_run) draw_text(g, L"● 转发中", gF_bold, COL_OK, sx, (float)g_rGameHostBtn.y, (float)S(320), (float)g_rGameHostBtn.h, 0, 1);
            bool active = g_agent_run || g_game_run;
            draw_text(g, g_game_hint1, active ? gF_bold : gF_small, active ? COL_PINE : COL_MUTED, fx, fy + S(304), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
            draw_text(g, g_game_hint2, gF_small, COL_MUTED, fx, fy + S(330), (float)(g_rCard.w - S(48)), (float)S(22), 0, 1);
        }
    }

    // 输入框边框（控件本体是原生 EDIT，画在它外面一圈）
    paint_edit_frame(g, g_rServer, true);
    paint_edit_frame(g, g_rRoom, true);
    paint_edit_frame(g, g_rKey, true);
    if (g_tab == 0) {
        paint_edit_frame(g, g_rContact, true);
        paint_edit_frame(g, g_rLabel, true);
        paint_edit_frame(g, g_rNote, true);
        paint_edit_frame(g, g_rResult, true);
    } else if (g_tab == 1) {
        paint_edit_frame(g, g_rAgentName, true);
        paint_edit_frame(g, g_rAllowExtra, true);
    } else if (g_tab == 2) {
        paint_edit_frame(g, g_rTarget, true);
        paint_edit_frame(g, g_rSocks, true);
        paint_edit_frame(g, g_rHttp, true);
    } else if (g_tab == 3) {
        paint_edit_frame(g, g_rFwdAgent, true);
        paint_edit_frame(g, g_rFwdListen, true);
        paint_edit_frame(g, g_rFwdTarget, true);
    } else {
        paint_edit_frame(g, g_rGamePorts, true);
        paint_edit_frame(g, g_rGameHost, true);
    }

    // ── 日志卡片 ──
    fill_round(g, (float)g_rLogCard.x, (float)g_rLogCard.y, (float)g_rLogCard.w, (float)g_rLogCard.h, (float)S(20), COL_SURFACE);
    stroke_round(g, (float)g_rLogCard.x + 0.5f, (float)g_rLogCard.y + 0.5f, (float)g_rLogCard.w - 1.0f, (float)g_rLogCard.h - 1.0f, (float)S(20), COL_LINE, 1.0f);
    draw_text(g, L"日志", gF_bold, COL_INK, (float)(g_rLogCard.x + S(18)), (float)(g_rLogCard.y + S(10)), (float)S(44), (float)S(24), 0, 1);
    {
        // 自定义复选框
        int bx = g_rAuto.x, by = g_rAuto.y + (g_rAuto.h - S(18)) / 2;
        if (g_autoscroll) {
            fill_round(g, (float)bx, (float)by, (float)S(18), (float)S(18), (float)S(5), COL_PINE);
            Gdiplus::Pen pen(COL_WHITE, (float)S(2.0f));
            pen.SetStartCap(Gdiplus::LineCapRound);
            pen.SetEndCap(Gdiplus::LineCapRound);
            Gdiplus::PointF pts[3] = { Gdiplus::PointF((float)(bx + S(4)), (float)(by + S(9))), Gdiplus::PointF((float)(bx + S(7.5f)), (float)(by + S(12.5f))), Gdiplus::PointF((float)(bx + S(14)), (float)(by + S(5.5f))) };
            g.DrawLines(&pen, pts, 3);
        } else {
            fill_round(g, (float)bx, (float)by, (float)S(18), (float)S(18), (float)S(5), COL_SURFACE);
            stroke_round(g, (float)bx + 0.5f, (float)by + 0.5f, (float)S(18) - 1.0f, (float)S(18) - 1.0f, (float)S(5), COL_LINE_STRONG, 1.0f);
        }
        draw_text(g, L"自动滚到底", gF_small, COL_INK2, (float)(bx + S(26)), (float)g_rAuto.y, (float)S(100), (float)g_rAuto.h, 0, 1);
        paint_button(g, g_rClear, L"清空", 1, true, hover_is(ID_CLEAR));
    }
    paint_edit_frame(g, g_rLog, true);
}

// ───────────────────────── 行为 ─────────────────────────

static void push_server_args(std::vector<std::wstring>& args) {
    std::wstring s = trim(get_text(g_eServer));
    if (!s.empty()) { args.push_back(L"--server"); args.push_back(s); }
}

static void push_room_key_args(std::vector<std::wstring>& args) {
    args.push_back(L"--room"); args.push_back(trim(get_text(g_eRoom)));
    std::wstring k = get_text(g_eKey);
    if (!k.empty()) { args.push_back(L"--key"); args.push_back(k); }
}

static void do_apply() {
    read_fields_from_ui();
    if (!enabled_of(ID_APPLY)) return;
    std::vector<std::wstring> args;
    args.push_back(L"--room"); args.push_back(g_cfg.room);
    args.push_back(L"--contact"); args.push_back(g_cfg.contact);
    if (!g_cfg.label.empty()) { args.push_back(L"--label"); args.push_back(g_cfg.label); }
    if (!g_cfg.note.empty()) { args.push_back(L"--note"); args.push_back(g_cfg.note); }
    push_server_args(args);
    save_config();
    run_once(L"apply", args);
}

static void do_status() {
    read_fields_from_ui();
    std::vector<std::wstring> args;
    push_server_args(args);
    run_once(L"status", args);
}

static void toggle_agent() {
    if (proc_alive(g_agent_proc, L"跳板")) { stop_proc(g_agent_proc, L"跳板"); return; }
    read_fields_from_ui();
    if (!valid_room(g_cfg.room) || g_cfg.agent_name.empty()) return;
    std::vector<std::wstring> args;
    push_room_key_args(args);
    args.push_back(L"--name"); args.push_back(g_cfg.agent_name);
    if (g_allow_mode == 1) args.push_back(L"--allow-lan");
    else if (g_allow_mode == 2) args.push_back(L"--allow-any");
    for (auto& item : split_items(g_cfg.allow_extra)) { args.push_back(L"--allow"); args.push_back(item); }
    push_server_args(args);
    save_config();
    g_agent_proc = spawn_long(L"agent", args, L"跳板");
    if (!g_agent_proc) append_log(L"[跳板] 启动失败");
}

static void toggle_conn() {
    if (proc_alive(g_conn_proc, L"代理")) { stop_proc(g_conn_proc, L"代理"); return; }
    read_fields_from_ui();
    bool http_on = !g_cfg.http_port.empty();
    if (!valid_room(g_cfg.room) || g_cfg.target.empty() || !valid_port(g_cfg.socks_port) || (http_on && !valid_port(g_cfg.http_port))) return;
    std::vector<std::wstring> args;
    push_room_key_args(args);
    args.push_back(L"--to"); args.push_back(g_cfg.target);
    args.push_back(L"--socks"); args.push_back(L"127.0.0.1:" + g_cfg.socks_port);
    if (http_on) { args.push_back(L"--http"); args.push_back(L"127.0.0.1:" + g_cfg.http_port); }
    args.push_back(L"--p2p");
    args.push_back(g_p2p_mode == 1 ? L"off" : (g_p2p_mode == 2 ? L"only" : L"auto"));
    push_server_args(args);
    save_config();
    g_conn_proc = spawn_long(L"connect", args, L"代理");
    if (!g_conn_proc) append_log(L"[代理] 启动失败");
}

static void toggle_fwd() {
    if (proc_alive(g_fwd_proc, L"转发")) { stop_proc(g_fwd_proc, L"转发"); return; }
    read_fields_from_ui();
    if (!valid_room(g_cfg.room) || g_cfg.fwd_agent.empty() || !valid_port(g_cfg.fwd_listen) || g_cfg.fwd_target.find(L':') == std::wstring::npos) return;
    std::vector<std::wstring> args;
    push_room_key_args(args);
    args.push_back(L"--to"); args.push_back(g_cfg.fwd_agent);
    args.push_back(L"--listen"); args.push_back(L"127.0.0.1:" + g_cfg.fwd_listen);
    args.push_back(L"--target"); args.push_back(g_cfg.fwd_target);
    args.push_back(L"--proto"); args.push_back(g_fwd_proto == 1 ? L"udp" : L"tcp");
    push_server_args(args);
    save_config();
    g_fwd_proc = spawn_long(L"forward", args, L"转发");
    if (!g_fwd_proc) append_log(L"[转发] 启动失败");
}

static void check_game_procs() {
    for (size_t i = 0; i < g_game_procs.size();) {
        HANDLE h = g_game_procs[i];
        if (WaitForSingleObject(h, 0) == WAIT_TIMEOUT) { i++; continue; }
        DWORD code = 0;
        GetExitCodeProcess(h, &code);
        CloseHandle(h);
        g_game_procs.erase(g_game_procs.begin() + i);
        if (g_hwnd) PostMessageW(g_hwnd, WM_APP_LOG, 0, (LPARAM)new LogMsg{ L"游戏", L"一条转发的进程退出了（代码 " + std::to_wstring((int)code) + L"）" });
    }
    g_game_run = !g_game_procs.empty();
}

static void stop_game_procs() {
    for (HANDLE h : g_game_procs) { TerminateProcess(h, 0); WaitForSingleObject(h, 2000); CloseHandle(h); }
    g_game_procs.clear();
    g_game_run = false;
    if (g_hwnd) PostMessageW(g_hwnd, WM_APP_LOG, 0, (LPARAM)new LogMsg{ L"游戏", L"已停止全部游戏转发" });
}

static void toggle_game_join() {
    check_game_procs();
    if (!g_game_procs.empty()) { stop_game_procs(); return; }
    read_fields_from_ui();
    if (!valid_room(g_cfg.room) || g_cfg.game_host.empty()) return;
    auto specs = parse_port_specs(g_cfg.game_ports);
    if (specs.empty()) {
        append_log(L"[游戏] 端口格式不对：写成 25565:tcp 或 24642:udp，多个用逗号隔开");
        return;
    }
    save_config();
    for (const auto& sp : specs) {
        std::vector<std::wstring> args;
        push_room_key_args(args);
        args.push_back(L"--to"); args.push_back(g_cfg.game_host);
        args.push_back(L"--listen"); args.push_back(L"127.0.0.1:" + std::to_wstring(sp.port));
        args.push_back(L"--target"); args.push_back(L"127.0.0.1:" + std::to_wstring(sp.port));
        args.push_back(L"--proto"); args.push_back(sp.udp ? L"udp" : L"tcp");
        push_server_args(args);
        HANDLE h = spawn_long(L"forward", args, L"游戏");
        if (h) g_game_procs.push_back(h);
        else append_log(L"[游戏] 转发 " + std::to_wstring(sp.port) + L" 启动失败");
    }
    g_game_run = !g_game_procs.empty();
}

static void update_fp();

static void do_action(int id) {
    if (id >= ID_TAB0 && id <= ID_TAB4) {
        show_tab(id - ID_TAB0);
        if (id == ID_TAB0) update_fp();
        SetFocus(g_hwnd);
        return;
    }
    if (id >= ID_GAME_CHIP0 && id < ID_GAME_CHIP0 + 8) {
        g_game_idx = id - ID_GAME_CHIP0;
        if (g_game_idx > 0) SetWindowTextW(g_eGamePorts, GAME_PRESETS[g_game_idx].ports);
        return;
    }
    switch (id) {
    case ID_APPLY: do_apply(); break;
    case ID_STATUS: do_status(); break;
    case ID_ADMIN: ShellExecuteW(nullptr, L"open", L"https://yunti.shiorko.dpdns.org/admin", nullptr, nullptr, SW_SHOWNORMAL); break;
    case ID_CLEAR: SetWindowTextW(g_eLog, L""); break;
    case ID_AUTO: g_autoscroll = !g_autoscroll; break;
    case ID_AGENT_BTN: toggle_agent(); running_now(); compute_hints(); break;
    case ID_CONN_BTN: toggle_conn(); running_now(); compute_hints(); break;
    case ID_FWD_BTN: toggle_fwd(); running_now(); compute_hints(); break;
    case ID_GAME_HOST: toggle_agent(); running_now(); compute_hints(); break;
    case ID_GAME_JOIN: toggle_game_join(); running_now(); compute_hints(); break;
    case ID_ALLOW0: case ID_ALLOW1: case ID_ALLOW2: g_allow_mode = id - ID_ALLOW0; break;
    case ID_P2P0: case ID_P2P1: case ID_P2P2: g_p2p_mode = id - ID_P2P0; break;
    case ID_PROTO0: case ID_PROTO1: g_fwd_proto = id - ID_PROTO0; break;
    default: break;
    }
}

static void refresh_state() {
    running_now();
    compute_hints();
    update_enabled();
    InvalidateRect(g_hwnd, nullptr, FALSE);
}

static void update_fp() {
    std::wstring path = std::wstring(get_env(L"USERPROFILE", L".")) + L"\\.yunti\\identity.json";
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    std::wstring fp;
    if (h != INVALID_HANDLE_VALUE) {
        std::string raw;
        char buf[4096];
        DWORD n = 0;
        while (ReadFile(h, buf, sizeof(buf), &n, nullptr) && n) raw.append(buf, n);
        CloseHandle(h);
        size_t p = raw.find("fp1_");
        if (p != std::string::npos) {
            size_t e = p + 4;
            while (e < raw.size() && ((raw[e] >= 'a' && raw[e] <= 'f') || (raw[e] >= '0' && raw[e] <= '9'))) e++;
            fp = from_utf8(raw.substr(p, e - p));
        }
    }
    g_fp_text = fp.empty() ? L"本机设备指纹：还没生成（提交一次申请就会生成）" : (L"本机设备指纹：" + fp);
}

// ───────────────────────── 窗口过程 ─────────────────────────

static UINT query_dpi(HWND hwnd) {
    typedef UINT(WINAPI* Fn)(HWND);
    static Fn fn = nullptr;
    static bool tried = false;
    if (!tried) {
        tried = true;
        HMODULE u = GetModuleHandleW(L"user32.dll");
        fn = u ? (Fn)GetProcAddress(u, "GetDpiForWindow") : nullptr;
    }
    if (fn) {
        UINT d = fn(hwnd);
        if (d >= 72) return d;
    }
    HDC hdc = GetDC(hwnd);
    int d = GetDeviceCaps(hdc, LOGPIXELSX);
    ReleaseDC(hwnd, hdc);
    return d > 0 ? d : 96;
}

static void apply_dpi(HWND hwnd) {
    g_dpi = query_dpi(hwnd);
    g_scale = g_dpi / 96.0f;
    mk_fonts();
    for (HWND h : g_allEdits) SendMessageW(h, WM_SETFONT, (WPARAM)(h == g_eLog ? gH_log : gH_edit), TRUE);
    layout(hwnd);
    InvalidateRect(hwnd, nullptr, TRUE);
}

static HWND mk_edit(int id, int tab, bool multiline) {
    DWORD style = multiline ? (ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL | WS_VSCROLL) : (ES_LEFT | ES_AUTOHSCROLL);
    HWND h = CreateWindowExW(0, L"EDIT", L"", WS_CHILD | WS_VISIBLE | style, 0, 0, 10, 10, g_hwnd, (HMENU)(INT_PTR)id, g_hinst, nullptr);
    SendMessageW(h, WM_SETFONT, (WPARAM)(multiline ? gH_log : gH_edit), TRUE);
    if (multiline) SendMessageW(h, EM_SETLIMITTEXT, 500000, 0);
    g_allEdits.push_back(h);
    return h;
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_CREATE: {
        g_hwnd = hwnd;
        if (!g_ff) {
            g_ff = new Gdiplus::FontFamily(L"Microsoft YaHei UI");
            if (!g_ff->IsAvailable()) {
                delete g_ff;
                g_ff = new Gdiplus::FontFamily(L"SimHei");
            }
        }
        g_eServer = mk_edit(ED_SERVER, -1, false);
        g_eRoom = mk_edit(ED_ROOM, -1, false);
        g_eKey = mk_edit(ED_KEY, -1, false);
        g_eContact = mk_edit(ED_CONTACT, 0, false);
        g_eLabel = mk_edit(ED_LABEL, 0, false);
        g_eNote = mk_edit(ED_NOTE, 0, false);
        g_eResult = mk_edit(ED_RESULT, 0, true);
        g_eAgentName = mk_edit(ED_AGENT_NAME, 1, false);
        g_eAllowExtra = mk_edit(ED_ALLOW_EXTRA, 1, false);
        g_eTarget = mk_edit(ED_TARGET, 2, false);
        g_eSocks = mk_edit(ED_SOCKS, 2, false);
        g_eHttp = mk_edit(ED_HTTP, 2, false);
        g_eFwdAgent = mk_edit(ED_FWD_AGENT, 3, false);
        g_eFwdListen = mk_edit(ED_FWD_LISTEN, 3, false);
        g_eFwdTarget = mk_edit(ED_FWD_TARGET, 3, false);
        g_eGamePorts = mk_edit(ED_GAME_PORTS, 4, false);
        g_eGameHost = mk_edit(ED_GAME_HOST, 4, false);
        g_eLog = mk_edit(ED_LOG, -1, true);

        write_fields_to_ui();
        update_fp();
        g_dpi = query_dpi(hwnd);
        g_scale = g_dpi / 96.0f;
        mk_fonts();
        for (HWND h : g_allEdits) SendMessageW(h, WM_SETFONT, (WPARAM)(h == g_eLog ? gH_log : gH_edit), TRUE);
        layout(hwnd);
        show_tab(0);
        running_now();
        compute_hints();
        SetTimer(hwnd, 1, 350, nullptr);
        return 0;
    }
    case WM_SIZE:
        if (g_eLog) { layout(hwnd); InvalidateRect(hwnd, nullptr, FALSE); }
        return 0;
    case WM_ERASEBKGND:
        return 1;
    case WM_PAINT: {
        PAINTSTRUCT ps;
        HDC hdc = BeginPaint(hwnd, &ps);
        RECT rc;
        GetClientRect(hwnd, &rc);
        int w = rc.right, h = rc.bottom;
        if (w > 0 && h > 0) {
            HDC mem = CreateCompatibleDC(hdc);
            HBITMAP bmp = CreateCompatibleBitmap(hdc, w, h);
            HGDIOBJ old = SelectObject(mem, bmp);
            {
                Gdiplus::Graphics g(mem);
                paint_all(g, w, h);
            }
            BitBlt(hdc, 0, 0, w, h, mem, 0, 0, SRCCOPY);
            SelectObject(mem, old);
            DeleteObject(bmp);
            DeleteDC(mem);
        }
        EndPaint(hwnd, &ps);
        return 0;
    }
    case WM_TIMER: {
        static std::wstring prevHint1, prevHint2, prevAH, prevFH;
        static bool prevRun[3] = { false, false, false };
        std::wstring old1 = g_conn_hint1, old2 = g_conn_hint2, oldA = g_agent_hint, oldF = g_fwd_hint, oldG1 = g_game_hint1, oldG2 = g_game_hint2;
        bool oldRun[3] = { g_agent_run, g_conn_run, g_fwd_run };
        bool oldGameRun = g_game_run;
        running_now();
        compute_hints();
        bool changed = old1 != g_conn_hint1 || old2 != g_conn_hint2 || oldA != g_agent_hint || oldF != g_fwd_hint || oldG1 != g_game_hint1 || oldG2 != g_game_hint2 || oldGameRun != g_game_run ||
            oldRun[0] != g_agent_run || oldRun[1] != g_conn_run || oldRun[2] != g_fwd_run;
        if (g_rtt_at && GetTickCount64() - g_rtt_at > 15000) {
            g_rtt_at = 0;
            g_rtt_p2p = -1;
            g_rtt_relay = -1;
            changed = true;
        }
        if (changed) {
            update_enabled();
            InvalidateRect(hwnd, nullptr, FALSE);
        }
        return 0;
    }
    case WM_MOUSEMOVE: {
        TRACKMOUSEEVENT tme{ sizeof(tme), TME_LEAVE, hwnd, 0 };
        TrackMouseEvent(&tme);
        POINT p{ (short)LOWORD(lp), (short)HIWORD(lp) };
        Hot* h = hot_at(p.x, p.y);
        int id = (h && h->enabled) ? h->id : 0;
        if (id != g_hover) { g_hover = id; InvalidateRect(hwnd, nullptr, FALSE); }
        return 0;
    }
    case WM_MOUSELEAVE:
        if (g_hover) { g_hover = 0; InvalidateRect(hwnd, nullptr, FALSE); }
        return 0;
    case WM_LBUTTONDOWN: {
        POINT p{ (short)LOWORD(lp), (short)HIWORD(lp) };
        Hot* h = hot_at(p.x, p.y);
        if (h && h->enabled) {
            g_press = h->id;
            SetCapture(hwnd);
            SetFocus(hwnd);
        } else {
            SetFocus(hwnd);
        }
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
    }
    case WM_LBUTTONUP: {
        if (g_press) {
            int id = g_press;
            g_press = 0;
            ReleaseCapture();
            POINT p{ (short)LOWORD(lp), (short)HIWORD(lp) };
            Hot* h = hot_at(p.x, p.y);
            if (h && h->id == id && h->enabled) {
                do_action(id);
                running_now();
                compute_hints();
                update_enabled();
                InvalidateRect(hwnd, nullptr, FALSE);
            }
        }
        return 0;
    }
    case WM_SETCURSOR: {
        if (LOWORD(lp) == HTCLIENT) {
            POINT p;
            GetCursorPos(&p);
            ScreenToClient(hwnd, &p);
            Hot* h = hot_at(p.x, p.y);
            if (h && h->enabled) {
                SetCursor(LoadCursorW(nullptr, IDC_HAND));
                return TRUE;
            }
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
    case WM_COMMAND: {
        int id = LOWORD(wp);
        int code = HIWORD(wp);
        if (id >= ED_SERVER && id <= ED_GAME_HOST) {
            if (code == EN_CHANGE) {
                update_enabled();
                InvalidateRect(hwnd, nullptr, FALSE);
            } else if (code == EN_SETFOCUS) {
                g_focus_edit = (HWND)lp;
                InvalidateRect(hwnd, nullptr, FALSE);
            } else if (code == EN_KILLFOCUS) {
                if (g_focus_edit == (HWND)lp) g_focus_edit = nullptr;
                InvalidateRect(hwnd, nullptr, FALSE);
            }
        }
        return 0;
    }
    case WM_APP_LOG: {
        LogMsg* m = (LogMsg*)lp;
        if (m) {
            size_t pos = m->line.find(L"[延迟]");
            if (pos != std::wstring::npos) {
                std::wstring rest = m->line.substr(pos);
                g_rtt_p2p = -1;
                size_t p1 = rest.find(L"P2P ");
                if (p1 != std::wstring::npos) { p1 += 4; int v = _wtoi(rest.c_str() + p1); if (v > 0) g_rtt_p2p = v; }
                g_rtt_relay = -1;
                size_t p2 = rest.find(L"中继 ");
                if (p2 != std::wstring::npos) { p2 += 3; int v = _wtoi(rest.c_str() + p2); if (v > 0) g_rtt_relay = v; }
                g_rtt_at = GetTickCount64();
                delete m;
                InvalidateRect(g_hwnd, nullptr, FALSE);
                return 0;
            }
            if (m->tag.empty() && m->line.rfind(L"[", 0) == 0) append_log(m->line);
            else append_log(L"[" + m->tag + L"] " + m->line);
            delete m;
        }
        return 0;
    }
    case WM_APP_ONCE: {
        std::wstring* t = (std::wstring*)lp;
        g_busy_once = false;
        if (t) {
            SetWindowTextW(g_eResult, t->c_str());
            size_t s = 0;
            while (s < t->size()) {
                size_t e = t->find(L'\n', s);
                if (e == std::wstring::npos) e = t->size();
                std::wstring line = t->substr(s, e - s);
                if (!line.empty() && line.back() == L'\r') line.pop_back();
                if (!line.empty()) append_log(L"[命令] " + line);
                if (e == t->size()) break;
                s = e + 1;
            }
            delete t;
        }
        update_fp();
        update_enabled();
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
    }
    case WM_CTLCOLOREDIT:
    case WM_CTLCOLORSTATIC: {
        HDC hdc = (HDC)wp;
        HWND h = (HWND)lp;
        if (h == g_eLog || h == g_eResult || h == g_eContact || h == g_eLabel || h == g_eNote || h == g_eAgentName || h == g_eAllowExtra || h == g_eTarget || h == g_eSocks || h == g_eHttp || h == g_eFwdAgent || h == g_eFwdListen || h == g_eFwdTarget || h == g_eServer || h == g_eRoom || h == g_eKey || h == g_eGamePorts || h == g_eGameHost) {
            SetTextColor(hdc, RGB(0x1b, 0x20, 0x1c));
            SetBkColor(hdc, RGB(0xff, 0xfd, 0xf7));
            static HBRUSH br = nullptr;
            if (!br) br = CreateSolidBrush(RGB(0xff, 0xfd, 0xf7));
            return (LRESULT)br;
        }
        SetBkColor(hdc, RGB(0xf6, 0xf3, 0xea));
        static HBRUSH br2 = nullptr;
        if (!br2) br2 = CreateSolidBrush(RGB(0xf6, 0xf3, 0xea));
        return (LRESULT)br2;
    }
    case WM_CTLCOLORLISTBOX: {
        HDC hdc = (HDC)wp;
        SetTextColor(hdc, RGB(0x1b, 0x20, 0x1c));
        SetBkColor(hdc, RGB(0xff, 0xfd, 0xf7));
        static HBRUSH br = nullptr;
        if (!br) br = CreateSolidBrush(RGB(0xff, 0xfd, 0xf7));
        return (LRESULT)br;
    }
    case WM_DPICHANGED: {
        g_dpi = HIWORD(wp);
        RECT* r = (RECT*)lp;
        SetWindowPos(hwnd, nullptr, r->left, r->top, r->right - r->left, r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE);
        g_scale = g_dpi / 96.0f;
        mk_fonts();
        for (HWND h : g_allEdits) SendMessageW(h, WM_SETFONT, (WPARAM)(h == g_eLog ? gH_log : gH_edit), TRUE);
        layout(hwnd);
        InvalidateRect(hwnd, nullptr, TRUE);
        return 0;
    }
    case WM_GETMINMAXINFO: {
        MINMAXINFO* mm = (MINMAXINFO*)lp;
        RECT rc{ 0, 0, S(900), S(660) };
        DWORD st = (DWORD)GetWindowLongPtrW(hwnd, GWL_STYLE);
        DWORD ex = (DWORD)GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        AdjustWindowRectEx(&rc, st, FALSE, ex);
        mm->ptMinTrackSize.x = rc.right - rc.left;
        mm->ptMinTrackSize.y = rc.bottom - rc.top;
        return 0;
    }
    case WM_CLOSE:
        DestroyWindow(hwnd);
        return 0;
    case WM_DESTROY:
        read_fields_from_ui();
        save_config();
        for (HANDLE* h : { &g_agent_proc, &g_conn_proc, &g_fwd_proc }) {
            if (*h) { TerminateProcess(*h, 0); WaitForSingleObject(*h, 1000); CloseHandle(*h); *h = nullptr; }
        }
        for (HANDLE h : g_game_procs) { TerminateProcess(h, 0); WaitForSingleObject(h, 1000); CloseHandle(h); }
        g_game_procs.clear();
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, PWSTR, int nShow) {
    g_hinst = hInst;
    load_config();
    Gdiplus::GdiplusStartupInput gi;
    ULONG_PTR gdipToken = 0;
    Gdiplus::GdiplusStartup(&gdipToken, &gi, nullptr);
    if (!ensure_runtime()) {
        MessageBoxW(nullptr, L"找不到内嵌的运行时，也没能解压出来。\n请确认程序文件完整，且能写入 %LOCALAPPDATA%\\yunti-desktop。", L"云梯 yunti", MB_ICONERROR);
        return 1;
    }
    INITCOMMONCONTROLSEX icc{ sizeof(icc), ICC_STANDARD_CLASSES };
    InitCommonControlsEx(&icc);

    WNDCLASSW wc{};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hIcon = LoadIconW(nullptr, IDI_APPLICATION);
    wc.hbrBackground = nullptr;
    wc.lpszClassName = L"YuntiDesktopWnd";
    RegisterClassW(&wc);

    HDC sdc = GetDC(nullptr);
    int sdpi = GetDeviceCaps(sdc, LOGPIXELSX);
    ReleaseDC(nullptr, sdc);
    float isc = sdpi >= 72 ? sdpi / 96.0f : 1.0f;
    RECT rc{ 0, 0, (int)(1000 * isc + 0.5f), (int)(790 * isc + 0.5f) };
    DWORD style = WS_OVERLAPPEDWINDOW;
    AdjustWindowRectEx(&rc, style, FALSE, 0);
    HWND hwnd = CreateWindowExW(0, wc.lpszClassName, L"云梯 yunti", style | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, rc.right - rc.left, rc.bottom - rc.top, nullptr, nullptr, hInst, nullptr);
    if (!hwnd) return 1;
    ShowWindow(hwnd, nShow);
    UpdateWindow(hwnd);

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    del_fonts();
    delete g_ff;
    Gdiplus::GdiplusShutdown(gdipToken);
    return 0;
}
