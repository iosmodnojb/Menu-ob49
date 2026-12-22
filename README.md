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
\n\n## Bản vá v1.6\n- Lịch sử hiển thị thông báo lỗi cụ thể thay vì kẹt ở “Đang tải…”.\n- API trình duyệt có thời gian chờ 15 giây.\n- Lỗi nguồn dữ liệu không chặn tải lịch sử cục bộ và thống kê lịch sử.\n- Tự thử tải lại theo chu kỳ cập nhật 10 giây.\n

## Bản v1.7 – Lịch sử không dùng thời gian
- Bỏ các trường thời gian khỏi bản ghi dự đoán/lịch sử (generatedAt, settledAt, createdAt, updatedAt, timestamp, time, date).
- Lịch sử được định danh theo bàn và chuỗi `ket_qua` tại thời điểm tạo dự đoán.
- Khi chuỗi `ket_qua` có kết quả tiếp theo, hệ thống đối chiếu với dự đoán đang chờ để cập nhật WIN/LOSS.
- Dữ liệu lịch sử cũ được giữ lại; các trường thời gian cũ được loại bỏ khi nạp/lưu lại.
