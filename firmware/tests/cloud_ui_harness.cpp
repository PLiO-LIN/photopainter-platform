/* Host-side probe for the pure cloud-mode bitmaps, text renderer and screens.
 * test_cloud_ui.py compiles this together with cloud_ui_*.cpp and qrcodegen.c. */
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "cloud_ui_font.h"
#include "cloud_ui_screens.h"

namespace {
constexpr int kWidth = 800;
constexpr int kHeight = 480;
constexpr size_t kBytes = (size_t)kWidth * kHeight / 2;

bool write_buffer(const std::string &dir, const char *name, const uint8_t *buf) {
    std::string path = dir + "/" + name + ".bin";
    FILE *f = std::fopen(path.c_str(), "wb");
    if (f == nullptr) return false;
    size_t written = std::fwrite(buf, 1, kBytes, f);
    std::fclose(f);
    return written == kBytes;
}
} // namespace

int main(int argc, char **argv) {
    if (argc < 2) {
        std::fprintf(stderr, "usage: cloud_ui_harness render DIR | payload\n");
        return 2;
    }
    if (std::strcmp(argv[1], "payload") == 0) {
        char out[512];
        const char *ssid = "PhotoPainter-D378";
        const char *pass = "k7m2pq9x";
        bool ok = cloud_ui_wifi_qr_payload(out, sizeof(out), ssid, pass);
        std::printf("standard=%s\n", ok ? out : "<failed>");

        const char *odd_ssid = "My;Net:2,5\\\"x";
        const char *odd_pass = "pass;with,special:chars\\\"";
        ok = cloud_ui_wifi_qr_payload(out, sizeof(out), odd_ssid, odd_pass);
        std::printf("escaping=%s\n", ok ? out : "<failed>");

        char max_ssid[33];
        char max_pass[65];
        std::memset(max_ssid, 'S', 32);
        max_ssid[32] = '\0';
        std::memset(max_pass, 'p', 64);
        max_pass[64] = '\0';
        ok = cloud_ui_wifi_qr_payload(out, sizeof(out), max_ssid, max_pass);
        std::printf("max_length_ok=%d len=%zu\n", (int)ok, std::strlen(out));

        char too_long[700];
        std::memset(too_long, 'x', sizeof(too_long) - 1);
        too_long[sizeof(too_long) - 1] = '\0';
        out[0] = 'z';
        ok = cloud_ui_wifi_qr_payload(out, sizeof(out), too_long, "password1");
        std::printf("overflow_ok=%d cleared=%d\n", (int)ok, (int)(out[0] == '\0'));

        ok = cloud_ui_wifi_qr_payload(out, 8, "ssid", "password");
        std::printf("small_buffer_ok=%d\n", (int)ok);
        return 0;
    }
    if (std::strcmp(argv[1], "render") != 0 || argc < 3) {
        std::fprintf(stderr, "usage: cloud_ui_harness render DIR | payload\n");
        return 2;
    }

    const std::string dir = argv[2];
    static uint8_t buf[kBytes];

    cloud_ui_canvas_confirm_provisioning(buf);
    if (!write_buffer(dir, "confirm", buf)) return 1;

    bool wifi_qr_ok = cloud_ui_canvas_provisioning(buf, "PhotoPainter-D378", "k7m2pq9x");
    if (!write_buffer(dir, "provisioning", buf)) return 1;

    cloud_ui_canvas_pairing(
        buf, "https://photos.example.com:11400/pair?t=ppclaim_AbCdEfGhIjKlMnOpQrStUvWx",
        "482913", true);
    if (!write_buffer(dir, "pairing", buf)) return 1;

    {
        const char *lines[] = {
            "还没有设置云端服务器。",
            "长按机身 KEY，直到屏幕出现确认提示。",
            "请在 20 秒内再次长按 KEY 确认。",
            "随后会开启临时配网热点并显示二维码，",
            "用手机相机扫码即可连接。",
        };
        cloud_ui_canvas_message(buf, "连接 Wi-Fi 配网", lines, 5,
                                "配网需要长按 KEY 两次确认；成功后会自动重启。");
        if (!write_buffer(dir, "setup", buf)) return 1;
    }

    std::printf("wifi_qr_ok=%d\n", (int)wifi_qr_ok);
    std::printf("title_font_covers_ascii=%d body_font_covers_ascii=%d small_font_covers_ascii=%d\n",
                (int)cloud_ui_font_has_codepoint(&cloud_ui_font_title, 'A'),
                (int)cloud_ui_font_has_codepoint(&cloud_ui_font_body, 'A'),
                (int)cloud_ui_font_has_codepoint(&cloud_ui_font_small, 'A'));
    return 0;
}
