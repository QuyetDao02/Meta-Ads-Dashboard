# Meta Ads Dashboard Frontend

Frontend tĩnh cho repository `QuyetDao02/Meta-Ads-Dashboard`, đọc dữ liệu JSON đã có trong `docs/data/`. Không gọi Meta API và không cần Access Token ở trình duyệt.

## Cấu trúc cần đặt trong repository

```text
docs/
├── index.html
├── README-FRONTEND.md
├── css/
│   └── style.css
├── js/
│   └── app.js
└── data/
    ├── accounts.json
    └── ads/
        └── ACCOUNT_ID/
            └── YYYY-MM.json
```

## Bật GitHub Pages

1. Mở repository `https://github.com/QuyetDao02/Meta-Ads-Dashboard`.
2. Chọn **Settings** → **Pages**.
3. Ở **Build and deployment**, chọn **Deploy from a branch**.
4. Branch chọn `main`; Folder chọn `/docs`; nhấn **Save**.
5. Chờ GitHub tạo trang. Đường dẫn dự kiến: `https://quyetdao02.github.io/Meta-Ads-Dashboard/`.

## Cách dữ liệu được tải

- Tải `data/accounts.json` để lấy danh sách tài khoản.
- Chỉ lấy tài khoản không có trạng thái `REMOVED_FROM_TOKEN`.
- Với khoảng ngày đã chọn, tải các file tháng tương ứng trong `data/ads/{account_id}/{YYYY-MM}.json`.
- Tải tối đa 8 file đồng thời; cache trong phiên trình duyệt.
- Mặc định xem 7 ngày gần nhất và cấp Campaign.
- Chi tiêu được nhóm riêng theo `account_currency`, không cộng các loại tiền tệ khác nhau.
- Không tải toàn bộ lịch sử 365 ngày nếu người xem chưa chọn khoảng ngày đó.

## Lưu ý quan trọng

Repository đang Public và GitHub Pages là website công khai. Vì vậy toàn bộ dữ liệu JSON mà trang đọc được cũng có thể được người khác truy cập trực tiếp. Không đưa Access Token, leads, thông tin khách hàng hoặc dữ liệu cá nhân vào thư mục `docs/`.

Frontend này sử dụng Chart.js từ CDN và Google Fonts. Nếu CDN bị chặn, phần biểu đồ/font có thể không hiển thị đúng; bảng và số liệu vẫn hoạt động.

## Menu kiểu Meta Ads Manager

- Thanh bộ lọc phía trên: chọn tài khoản, ngày bắt đầu, ngày kết thúc.
- Thanh cấp dữ liệu: Chiến dịch / Nhóm quảng cáo (Ad sets) / Quảng cáo (Ads).
- Có thể xem toàn bộ Ad sets hoặc Ads bằng cách chọn tab tương ứng.
- Trong bảng Campaign, bấm tên chiến dịch để drill-down vào các Ad sets thuộc chiến dịch.
- Trong bảng Ad sets, bấm tên nhóm quảng cáo để drill-down vào Ads thuộc nhóm đó.
- Breadcrumb phía trên giúp quay lại cấp chiến dịch hoặc cấp nhóm quảng cáo.


## Hai chế độ xem riêng biệt

- **Dashboard**: hiển thị bản ghi theo từng ngày như chế độ báo cáo hiện tại.
- **Trình quản lý quảng cáo**: cộng dồn theo khóa `account_id + level + campaign_id/adset_id/ad_id` trong khoảng ngày đang chọn. Vì vậy cùng một ID chỉ còn một dòng trong cùng tài khoản và cùng cấp.
- Chi tiêu, hiển thị, tiếp cận, nhấp và kết quả được cộng tổng. CTR được tính lại bằng tổng nhấp / tổng hiển thị; CPC được tính bằng tổng chi tiêu / tổng nhấp.
- Không cộng gộp chéo giữa các tài khoản, kể cả khi ID trùng; tiền tệ vẫn hiển thị theo từng tài khoản.
- Trong Trình quản lý quảng cáo, bấm tên chiến dịch để xem nhóm quảng cáo, sau đó bấm tên nhóm để xem quảng cáo.

Sau khi cập nhật, giữ nguyên `docs/data/` và các workflow đồng bộ Backend.
