# NOVA BCR — Single Server

## Chạy
```bash
npm install
npm start
```
Mở `http://localhost:3000`.

## Tính năng
- Sảnh bàn và màn hình phân tích riêng cho từng bàn.
- Tự đối chiếu dự đoán với kết quả mới, lưu WIN/LOSS theo từng bàn.
- Sảnh đã bỏ ô tìm mã bàn, dòng hướng dẫn và tỷ lệ thắng.
- Bỏ phần mức cược và dữ liệu cược/lợi nhuận.
- Tự kiểm tra API; bàn không đổi kết quả quá ngưỡng 1–3 phút sẽ ẩn khỏi sảnh.
- Endpoint `/ping`; Keep Alive ping URL public khi có `KEEP_ALIVE_URL` hoặc `RENDER_EXTERNAL_URL`.

## Biến môi trường
`PORT`, `SOURCE_URL`, `POLL_INTERVAL_MS`, `STALE_MINUTES` (1–3), `KEEP_ALIVE_URL`, `KEEP_ALIVE_MS` (mặc định 10 phút).

Keep Alive không bảo đảm gói miễn phí hoạt động 24/7; chính sách ngủ của nền tảng vẫn có thể áp dụng.
