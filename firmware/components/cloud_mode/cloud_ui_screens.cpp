#include "cloud_ui_screens.h"

#include <cstdio>
#include <cstring>

#include "cloud_ui_font.h"
#include "qrcodegen.h"

namespace {
constexpr int kWidth = 800;
constexpr int kHeight = 480;

/* Values of ColorSelection in port_bsp/display_bsp.h. Kept local so host
 * previews do not need the ESP-IDF display headers. */
constexpr uint8_t kBlack = 0;
constexpr uint8_t kWhite = 1;
constexpr uint8_t kYellow = 2;
constexpr uint8_t kRed = 3;
constexpr uint8_t kBlue = 5;
constexpr uint8_t kGreen = 6;

inline void put_pixel(uint8_t *buf, int x, int y, uint8_t color) {
    if (x < 0 || x >= kWidth || y < 0 || y >= kHeight) return;
    size_t idx = (size_t)y * (kWidth / 2) + (size_t)(x / 2);
    if (x & 1) {
        buf[idx] = (uint8_t)((buf[idx] & 0xF0) | (color & 0x0F));
    } else {
        buf[idx] = (uint8_t)((color << 4) | (buf[idx] & 0x0F));
    }
}

void clear_canvas(uint8_t *buf) { std::memset(buf, 0x11, (size_t)kWidth * kHeight / 2); }

void draw_divider(uint8_t *buf, int y) {
    for (int x = 36; x < kWidth - 36; ++x) put_pixel(buf, x, y, kBlack);
}

void draw_text(uint8_t *buf, int x, int y, const char *text, const CloudUiFont *font) {
    cloud_ui_draw_text(buf, x, y, text, font, kBlack);
}

const uint8_t kDigits[10][7] = {
    {0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E}, {0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E},
    {0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F}, {0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E},
    {0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02}, {0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E},
    {0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E}, {0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08},
    {0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E}, {0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C},
};

void draw_pair_code(uint8_t *buf, int x, int y, const char *code, int scale) {
    int cx = x;
    for (const char *p = code; *p; ++p) {
        if (*p < '0' || *p > '9') {
            cx += 5 * scale;
            continue;
        }
        const uint8_t *rows = kDigits[*p - '0'];
        for (int r = 0; r < 7; ++r) {
            for (int c = 0; c < 5; ++c) {
                if (rows[r] & (1u << (4 - c))) {
                    for (int dy = 0; dy < scale; ++dy)
                        for (int dx = 0; dx < scale; ++dx)
                            put_pixel(buf, cx + c * scale + dx, y + r * scale + dy, kBlack);
                }
            }
        }
        cx += 6 * scale + 4;
    }
}

bool draw_qr(uint8_t *buf, int x, int y, int max_px, const char *text, qrcodegen_Ecc ecc) {
    if (text == nullptr || !*text) return false;
    uint8_t temp[qrcodegen_BUFFER_LEN_FOR_VERSION(15)];
    uint8_t qr[qrcodegen_BUFFER_LEN_FOR_VERSION(15)];
    bool ok = qrcodegen_encodeText(text, temp, qr, ecc, 1, 15, qrcodegen_Mask_AUTO, true);
    if (!ok) return false;
    int size = qrcodegen_getSize(qr);
    int total = size + 8; /* four-module quiet zone on every side */
    int scale = max_px / total;
    if (scale < 2) return false;
    if (scale > 10) scale = 10;
    int drawn = total * scale;
    if (drawn > max_px) return false;
    int ox = x + (max_px - drawn) / 2;
    int oy = y + (max_px - drawn) / 2;
    for (int yy = -4; yy < size + 4; ++yy) {
        for (int xx = -4; xx < size + 4; ++xx) {
            bool black = false;
            if (xx >= 0 && yy >= 0 && xx < size && yy < size) {
                black = qrcodegen_getModule(qr, xx, yy);
            }
            for (int dy = 0; dy < scale; ++dy)
                for (int dx = 0; dx < scale; ++dx)
                    put_pixel(buf, ox + (xx + 4) * scale + dx, oy + (yy + 4) * scale + dy,
                              black ? kBlack : kWhite);
        }
    }
    return true;
}

bool append_raw(char *out, size_t cap, size_t &used, const char *s) {
    while (*s) {
        if (used + 1 >= cap) return false;
        out[used++] = *s++;
    }
    out[used] = '\0';
    return true;
}

bool append_wifi_escaped(char *out, size_t cap, size_t &used, const char *s) {
    for (const unsigned char *p = reinterpret_cast<const unsigned char *>(s); *p; ++p) {
        bool special = *p == '\\' || *p == ';' || *p == ',' || *p == ':' || *p == '"';
        if (special) {
            if (used + 2 >= cap) return false;
            out[used++] = '\\';
        } else if (used + 1 >= cap) {
            return false;
        }
        out[used++] = (char)*p;
    }
    out[used] = '\0';
    return true;
}

void draw_footer(uint8_t *buf, const char *footer) {
    if (footer == nullptr || !*footer) return;
    draw_divider(buf, 436);
    cloud_ui_draw_wrapped(buf, 40, 442, footer, 720, 478, &cloud_ui_font_small, kBlack);
}
} // namespace

bool cloud_ui_wifi_qr_payload(char *out, size_t out_size, const char *ssid, const char *password) {
    if (out == nullptr || out_size == 0 || ssid == nullptr || password == nullptr) return false;
    out[0] = '\0';
    size_t used = 0;
    bool ok = append_raw(out, out_size, used, "WIFI:T:WPA;S:") &&
              append_wifi_escaped(out, out_size, used, ssid) &&
              append_raw(out, out_size, used, ";P:") &&
              append_wifi_escaped(out, out_size, used, password) &&
              append_raw(out, out_size, used, ";;");
    if (!ok) out[0] = '\0';
    return ok;
}

void cloud_ui_canvas_message(uint8_t *buf, const char *title, const char *const *lines,
                             int line_count, const char *footer) {
    if (buf == nullptr) return;
    clear_canvas(buf);
    if (title != nullptr) draw_text(buf, 40, 16, title, &cloud_ui_font_title);
    draw_divider(buf, 63);
    int y = 82;
    if (lines != nullptr) {
        for (int i = 0; i < line_count; ++i) {
            if (lines[i] == nullptr) continue;
            y = cloud_ui_draw_wrapped(buf, 40, y, lines[i], 720, 432, &cloud_ui_font_body, kBlack);
        }
    }
    draw_footer(buf, footer);
}

void cloud_ui_canvas_confirm_provisioning(uint8_t *buf) {
    const char *lines[] = {
        "请在 20 秒内再次长按 KEY 确认。",
        "短按 BOOT 取消。",
        "确认后会开启临时 Wi-Fi 热点并显示二维码。",
        "用手机相机扫码即可连接，无需输入热点密码。",
        "连接后在浏览器打开 192.168.4.1，",
        "填写 Wi-Fi 密码和云端服务器地址。",
        "保存成功后设备会自动重启。",
    };
    cloud_ui_canvas_message(buf, "开启配网热点？", lines, 7,
                            "为防误触需二次确认；热点在设置成功或 10 分钟后关闭。");
}

bool cloud_ui_canvas_provisioning(uint8_t *buf, const char *ssid, const char *password) {
    if (buf == nullptr) return false;
    if (ssid == nullptr) ssid = "?";
    if (password == nullptr) password = "?";
    clear_canvas(buf);
    draw_text(buf, 40, 16, "扫码连接 Wi-Fi 热点", &cloud_ui_font_title);
    draw_divider(buf, 63);

    char payload[256];
    bool payload_ok = cloud_ui_wifi_qr_payload(payload, sizeof(payload), ssid, password);
    bool qr_ok = payload_ok && draw_qr(buf, 40, 82, 334, payload, qrcodegen_Ecc_MEDIUM);
    if (!qr_ok) {
        draw_text(buf, 56, 110, "二维码生成失败。", &cloud_ui_font_body);
        draw_text(buf, 56, 152, "请手动连接热点，", &cloud_ui_font_body);
        draw_text(buf, 56, 194, "名称和密码在右侧。", &cloud_ui_font_body);
    }

    constexpr int rx = 386;
    draw_text(buf, rx, 78, "手机相机扫码，加入热点", &cloud_ui_font_body);
    draw_text(buf, rx, 122, "热点名称", &cloud_ui_font_small);
    draw_text(buf, rx, 154, ssid, &cloud_ui_font_title);
    draw_text(buf, rx, 200, "热点密码", &cloud_ui_font_small);
    draw_text(buf, rx, 230, password, &cloud_ui_font_title);
    draw_text(buf, rx, 280, "连接后打开浏览器，访问：", &cloud_ui_font_body);
    draw_text(buf, rx, 320, "http://192.168.4.1", &cloud_ui_font_title);
    draw_text(buf, rx, 368, "然后填写 Wi-Fi 与云端地址。", &cloud_ui_font_body);
    draw_footer(buf, "长按 KEY 3 秒可取消并重启。");
    return qr_ok;
}

void cloud_ui_canvas_pairing(uint8_t *buf, const char *claim_url, const char *pairing_code,
                             bool has_expiry) {
    if (buf == nullptr) return;
    clear_canvas(buf);
    draw_text(buf, 40, 14, "PhotoPainter 云相框", &cloud_ui_font_title);
    draw_text(buf, 40, 54, "用手机扫码绑定这台相框", &cloud_ui_font_body);
    draw_divider(buf, 94);

    bool qr_ok = claim_url != nullptr && draw_qr(buf, 40, 102, 322, claim_url, qrcodegen_Ecc_LOW);
    if (!qr_ok) {
        draw_text(buf, 56, 126, "二维码生成失败。", &cloud_ui_font_body);
        draw_text(buf, 56, 170, "请打开右侧链接", &cloud_ui_font_body);
        draw_text(buf, 56, 212, "或输入配对码。", &cloud_ui_font_body);
    }

    constexpr int rx = 386;
    draw_text(buf, rx, 102, "用手机扫码，或打开控制台", &cloud_ui_font_body);
    draw_text(buf, rx, 142, "「配对新相框」输入配对码：", &cloud_ui_font_body);
    draw_text(buf, rx, 188, "配对码", &cloud_ui_font_small);
    draw_pair_code(buf, 388, 224, pairing_code != nullptr ? pairing_code : "", 9);
    draw_text(buf, rx, 300, "或在浏览器打开：", &cloud_ui_font_body);
    if (claim_url != nullptr) {
        cloud_ui_draw_wrapped(buf, rx, 336, claim_url, 372, 434, &cloud_ui_font_small, kBlack);
    }
    draw_footer(buf, has_expiry ? "配对码有时效，请保持屏幕点亮。" : "PhotoPainter 云相框");
}

void cloud_ui_canvas_test_pattern(uint8_t *buf) {
    if (buf == nullptr) return;
    clear_canvas(buf);
    draw_text(buf, 40, 12, "显示测试图案", &cloud_ui_font_title);
    draw_text(buf, 40, 58, "E6R1 800 x 480 六色色带", &cloud_ui_font_body);
    const uint8_t colors[6] = {kBlack, kWhite, kYellow, kRed, kBlue, kGreen};
    for (int band = 0; band < 6; ++band) {
        int x0 = band * kWidth / 6;
        int x1 = (band + 1) * kWidth / 6;
        for (int y = 108; y < 432; ++y) {
            for (int x = x0; x < x1; ++x) put_pixel(buf, x, y, colors[band]);
        }
    }
}
