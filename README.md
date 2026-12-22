# NOVA BCR – Single Server v1.2

Toàn bộ giao diện HTML/CSS/JS được nhúng trong `server.js`. Không cần thư mục `public`.

## Cài đặt
```bash
npm install
npm start
```
Mở `http://localhost:3000`.

## Tự động kiểm tra API và lọc bàn đứng yên
- Server tự gọi API nguồn mỗi 10 giây (không phụ thuộc trình duyệt đang mở).
- Chỉ giữ bàn có chuỗi kết quả `ket_qua` thay đổi trong thời gian gần đây.
- Bàn không đổi kết quả quá 2 phút sẽ tự ẩn khỏi sảnh và `/api/ban`.
- Khi bàn có kết quả mới, bàn tự xuất hiện lại.
- Dữ liệu của bàn bị ẩn vẫn được theo dõi nội bộ để đối chiếu lịch sử dự đoán.
- Lần đầu server nhìn thấy một bàn, bàn được xem là mới trong thời gian ân hạn tương ứng.

Có thể cấu hình bằng biến môi trường:
- `PORT=3000`
- `SOURCE_URL=https://bcf-ayt4.onrender.com/sexy/all`
- `CACHE_MS=3000`
- `POLL_INTERVAL_MS=10000` (tần suất gọi API, tối thiểu 5000 ms)
- `STALE_MINUTES=2` (ngưỡng 1, 2 hoặc 3 phút; mặc định 2)

## API
- `GET /api/health` – trạng thái polling và số bàn đang hoạt động
- `GET /api/ban` – chỉ bàn còn cập nhật
- `GET /api/fullban` – danh sách bàn còn cập nhật
- `GET /api/:ban` – chi tiết một bàn còn cập nhật
- `GET /api/history?limit=100&ban=BAN01`
- `GET /api/settings`
- `POST /api/settings`
- `POST /api/history/reset`

## Lưu ý
Điểm 50.00–90.00% là điểm tín hiệu tham khảo, không phải xác suất thắng đã hiệu chuẩn. Baccarat có yếu tố ngẫu nhiên; không có thuật toán nào bảo đảm dự đoán chính xác 100%.
