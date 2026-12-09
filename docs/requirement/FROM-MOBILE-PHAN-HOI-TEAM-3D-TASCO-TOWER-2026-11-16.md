# Phản hồi gói Tasco Tower — triển khai Mobile song song với cập nhật asset

**Ngày:** 16/11/2026  
**Gửi:** Team 3D / Building Data Studio  
**Gói đã review:** `HANDOFF-mobile-3d-landmark-2026-11-10.zip`  
**Trạng thái tiếp nhận:** Nhận làm mẫu tích hợp — `INTEGRATION_PENDING`; chưa nghiệm thu để thay bản production.

Hi team,

Anh đã xem tài liệu, ba GLB, manifest, code tham khảo và video trong gói Tasco Tower; đồng thời kiểm dữ liệu và chạy thử qua Go baker hiện tại.

**Thống nhất triển khai song song:** Mobile/backend bắt đầu tích hợp với gói hiện tại; team 3D cập nhật các điểm bên dưới. Không cần chờ mọi hạng mục asset hoàn tất mới bắt đầu làm app. Khi có revision mới, Mobile sẽ kiểm, bake và cập nhật bundle tương ứng.

Phần vật liệu mới đã có dữ liệu thực tế và đủ để làm mẫu tích hợp. Các điểm pipeline/app chưa hỗ trợ thuộc trách nhiệm Mobile/backend; team không cần làm lại asset để né những giới hạn đó. Trước mắt tiếp tục tập trung Tasco; sau khi mẫu chạy đúng xuyên suốt GLB → bundle mobile → native renderer, hai bên mới chốt chuẩn để áp dụng cho Keangnam và các landmark còn lại.

## 1. Những phần đã xác nhận và tiếp nhận

| Hạng mục | Kết quả kiểm trên gói bàn giao |
|---|---|
| Vật liệu lit | Không còn `KHR_materials_unlit`; 24 material có khai báo lit và phân loại bề mặt |
| Kính opaque | Tất cả material là opaque theo khai báo/default glTF; giữ hướng này cho mẫu tích hợp |
| Single-sided | Không có material bật `doubleSided` |
| Normals | Mọi primitive có `NORMAL`, dữ liệu hữu hạn và độ dài gần 1; riêng tính nhất quán với winding cần kiểm thêm ở mục 3 |
| Emissive | Có nhóm riêng cho line LED, chữ TASCO, cửa tháp, sảnh và ánh LED hắt lên tường |
| Mask cửa | Có hai mask PNG; tách vật liệu kính có/không phát sáng |
| Lightmap | 9 primitive có `TEXCOORD_1`; material BAKED dùng `emissiveTexture.texCoord=1` và dùng chung một JPEG lightmap trong từng LOD |
| Texture | 15 image nhúng trong mỗi GLB, PNG/JPEG đọc được; không yêu cầu Draco/meshopt/KTX2 |
| Các LOD | Cùng bounds sau node transform, chiều cao khoảng 110,60 m và chân gần y=0 |
| Checksum | 11/11 mục trong `SHA256SUMS` khớp |

Đây là xác nhận về dữ liệu đầu vào. Chất lượng hình ảnh cuối trên native, vị trí so với footprint, hiệu năng và phát hành sẽ được nghiệm thu ở bước tích hợp.

## 2. Trả lời các câu hỏi team đang chờ Mobile

### 2.1. Go baker có giữ extras, UV1 và ảnh JPEG/PNG không?

**Hiện tại chưa giữ đủ contract vật liệu mới.**

- JPEG/PNG cho texture nền: đã hỗ trợ. Baker có thể resize/re-encode, nên không có nghĩa giữ nguyên byte ảnh nguồn.
- `material.extras.emissive_group`, `surface_type`, `emissive_strength`: chưa được bảo toàn theo contract này.
- `emissiveFactor`, `emissiveTexture` và bộ UV mà texture đó sử dụng: chưa có luồng đầy đủ xuống renderer.
- `TEXCOORD_1`: wire LMK3 hiện tại chưa có kênh tương ứng.

Chạy baker thật trên cả ba GLB đều thành công, nhưng đầu ra mỗi gói chỉ còn 12 model và 11 texture nền; hai mask và lightmap không đi theo đường dữ liệu hiện tại. Vì vậy việc upload/bake thành công chưa chứng minh vật liệu mới được giữ đúng.

**Mobile/backend sẽ xử lý:** mở rộng và version hóa hợp đồng dữ liệu, giữ đủ thuộc tính/vai trò texture/UV, sửa cách gộp primitive nếu cần, cập nhật decoder và shader native. Cờ `prelit` cũ không thay thế được lightmap LED mới: lightmap này phải cộng lên bề mặt vẫn nhận ánh sáng.

**Team 3D tiếp tục giữ nguyên ý đồ authoring:** không bake cửa đêm vào `baseColor`, không đổi UV1 thành UV0, không bỏ metadata để làm vừa pipeline cũ.

### 2.2. Budget theo thiết bị cho từng LOD là bao nhiêu?

**Chưa chốt budget production; Mobile sẽ đo với mẫu Tasco rồi cung cấp ngưỡng cho team.** Không cần team chờ budget để sửa winding, dọn geometry không dùng hoặc bổ sung hồ sơ.

Baseline hiện có:

| LOD | Dung lượng GLB | Tam giác | Đỉnh khai báo | Primitive / material | Texture RGBA8 có mip, ước lượng |
|---|---:|---:|---:|---:|---:|
| z17 | 885.864 byte | 13.198 | 21.789 | 24 / 24 | 22,25 MiB |
| z16 | 829.056 byte | 13.198 | 21.789 | 24 / 24 | 6,00 MiB |
| z15 | 803.804 byte | 13.171 | 21.611 | 24 / 24 | 1,50 MiB |

Ước lượng texture tính 4 byte/pixel và khoảng 4/3 cho mipmap, chưa dedup ảnh trùng, chưa tính mesh, staging, bản decode CPU, driver hoặc hai LOD cùng tồn tại. Đây không phải VRAM đã đo trên thiết bị và không phải budget đã duyệt.

Mobile cần đo trên thiết bị yếu nhất trong phạm vi release, với một và nhiều landmark, ở cả tải lần đầu, đổi LOD và chuyển preset. Budget sẽ bao gồm geometry, draw call/material, texture giải nén, peak RAM/VRAM và frame pacing. Không dùng kích thước GLB hoặc FPS trung bình làm tiêu chí duy nhất.

Trong thời gian đó, team có thể đề xuất phương án giảm chi tiết nhỏ/material ở z16/z15; chưa cần tự áp một tỷ lệ decimation cứng khi chưa có số đo.

### 2.3. Mức sáng theo chế độ và màu phản chiếu kính có giữ như đề xuất không?

**Nhận bộ số hiện tại làm baseline mỹ thuật để tích hợp, chưa chốt là bộ số production cuối cùng.**

- Giữ ý đồ Day không phát sáng; Dawn/Dusk/Night điều khiển bằng gain theo nhóm.
- Giữ phân biệt REPLACE cho bề mặt phát sáng và ADD cho `led_wash` trong mẫu thử, sau đó đối chiếu hình trên native.
- Cường độ cuối do app điều khiển. Team không sửa `baseColor`/`emissiveFactor` để bù chênh lệch giữa studio và app.
- Màu phản chiếu kính là baseline thử nghiệm. Proposal đang để reflection Day = 0; ghi rõ điều này trong ảnh tham chiếu để cùng xác nhận ý đồ.
- Cách chuyển preset và thời gian chuyển sẽ được Mobile thống nhất khi tích hợp.

Code JS bàn giao là tài liệu tham khảo hữu ích, nhưng không port nguyên xi rồi mặc định đã khớp app. App dùng fork MapLibre Native với lighting mở rộng; phép tính base lighting cần đối chiếu với ambient/directional hiện hành. Một probe đã cho thấy `resolveLight()` tham khảo không đọc được `light.intensity` dạng biểu thức theo zoom của app và fallback 0,5 thay vì giá trị day 0,2.

Mobile chịu trách nhiệm xử lý nguồn lighting đã evaluate, color space và hệ trục. Team cung cấp hình tham chiếu cùng điều kiện render để hai bên duyệt kết quả, không cần tự sửa native shader.

### 2.4. Bóng đổ dùng file tính sẵn hay app tự vẽ?

**Hướng ưu tiên cho MVP là thử bóng tính sẵn nếu phạm vi chỉ cần bóng phẳng trên mặt đất.** Mobile sẽ xác nhận cách vẽ và policy chuyển preset/Night; chưa coi ba file hiện tại là bóng đã nghiệm thu.

Bộ mặt trời trong gói đang khác preset app hiện hành:

| Preset | Gói hiện tại: azimuth / elevation | App mặc định tại thời điểm review: azimuth / elevation |
|---|---|---|
| Dawn | 120° / 40° | 90° / 40° |
| Day | 180° / 70° | 180° / 90° |
| Dusk | 240° / 10° | 270° / 40° |

Quy ước: azimuth tính theo chiều kim đồng hồ từ Bắc; elevation là độ cao mặt trời trên đường chân trời. Trong app, polar đo từ đỉnh nên `elevation = 90° − polar`.

Mobile sẽ cung cấp/xác nhận cấu hình bake thống nhất trước khi team xuất bộ shadow cuối. Với Night, app hiện còn cấu hình ánh sáng hướng/bóng trăng; không mặc định suy từ câu “không có nắng” rằng cả app không có bóng. Policy landmark Night cần chốt cùng Mobile, team chưa cần tự sản xuất thêm file Night.

Bóng GeoJSON phẳng không thay thế bóng đổ lên tường hoặc nhận bóng từ công trình khác. Nếu phạm vi cần các hiệu ứng đó, Mobile phải tích hợp caster/receiver của engine. File tính sẵn tránh tính shadow map động nhưng vẫn có chi phí GPU để vẽ fill và overdraw.

## 3. Các cập nhật đề nghị team 3D thực hiện

### R1 — Kiểm và sửa winding/normal — ưu tiên trước nghiệm thu hình ảnh

Ở material **`TM_FACADE_TT_02_TowerCharcoal_BAKED`**, kiểm số học phát hiện hai tam giác diện tích đáng kể có hướng normal từ winding ngược với vertex normals:

| LOD tham chiếu | Face trong primitive, 0-based | Diện tích |
|---|---:|---:|
| z17 / z16 | 128 | Khoảng 2,7540 m² |
| z17 / z16 | 137 | Khoảng 2,6775 m² |

Bất đồng tương ứng tồn tại ở cả ba LOD; tổng diện tích khoảng 5,43 m². Chỉ số face có thể đổi sau export, nên dùng thêm tọa độ ở phụ lục để tìm.

Đây là bằng chứng winding và normals không nhất quán, chưa phải kết luận mặt nào sẽ mất ở mọi góc camera. Đề nghị team:

1. Kiểm hướng mặt ngoài thực tế và chỉnh winding hoặc normals cho đúng.
2. Kiểm lại với back-face culling bật, orbit đủ các hướng và góc cao/thấp.
3. Gửi ảnh hoặc video ngắn xác nhận kết quả cùng revision GLB đã sửa.

Không bật lại `doubleSided` toàn bộ để che vấn đề. Nếu có mặt thật sự cần nhìn hai phía, liệt kê ngoại lệ và lý do để thống nhất hỗ trợ.

### R2 — Dọn geometry suy biến và kiểm chênh lệch giữa LOD

Probe đếm khoảng **519 tam giác suy biến/gần zero-area ở z17/z16 và 521 ở z15**, với ngưỡng `length(cross(edge1, edge2)) < 1e-10` sau transform sang mét. Cross này bằng hai lần diện tích tam giác.

Đề nghị loại bỏ geometry không đóng góp hình ảnh hoặc giải thích phần cần giữ. Các mặt bất đồng normals cực nhỏ không nên bị gộp với hai mặt lớn ở R1 để suy ra mức độ lỗi hình ảnh.

Tổng diện tích các tam giác z15 khoảng 34.725 m², còn z16/z17 khoảng 33.258 m², chênh khoảng +4,4% dù bounds giống nhau. Con số này chưa chứng minh có mặt chồng, nhưng cần kiểm nguyên nhân, silhouette và topology khi chuyển LOD; không coi các geometry giống hệt nhau chỉ vì số tam giác gần bằng nhau.

### R3 — Hoàn thiện LOD theo budget sau mẫu tích hợp

Giảm độ phân giải ảnh hiện tại có lợi rõ rệt cho bộ nhớ và được ghi nhận. Tuy nhiên:

- z16 giữ nguyên 13.198 tam giác so với z17.
- z15 chỉ giảm 27 tam giác, khoảng 0,205%.
- Cả ba vẫn có 24 primitive/material.

Vì vậy mục tiêu LOD trung/xa giảm geometry và draw submission chưa hoàn tất. Sau khi Mobile cung cấp budget, đề nghị team giảm chi tiết nhỏ và geometry phụ, giữ silhouette/đặc điểm nhận diện; gộp material/atlas chỉ khi không làm mất ý nghĩa nhóm kính/đèn.

Mỗi LOD phải có UV và lightmap tương thích với chính nó. Hiện UV1/lightmap được repack khác nhau giữa các LOD; team bàn giao chúng thành cặp đúng phiên bản. Kiểm không nhảy vị trí ô cửa, nhấp nháy đèn, mất logo hoặc hở mái khi đổi mức.

Việc chờ budget không chặn Mobile dùng ba LOD hiện tại để triển khai đường chọn/tải/đổi asset.

### R4 — Cập nhật shadow sau khi thống nhất cấu hình bake

Sau khi Mobile xác nhận bộ preset/placement, team bake lại shadow tương ứng. Khi xuất:

- Dùng cùng origin-anchor và transform với GLB.
- Ghi GLB revision/hash nguồn, hướng/độ cao mặt trời và quy ước tọa độ.
- Chuẩn hóa phần bóng fill thành Polygon/MultiPolygon hợp lệ; bỏ thành phần LineString/Point/MultiPoint không có diện tích. Gói hiện có các thành phần này bên trong GeometryCollection.
- Kiểm topology, ring khép kín và tọa độ lon/lat; ghi rõ có giữ phần footprint trong polygon bóng hay không để Mobile xử lý đúng.

Mobile xử lý thứ tự layer, opacity, chuyển preset và tránh bóng kép với extrusion gốc. Không yêu cầu team thay thế renderer hoặc tự quyết định bóng Night.

### R5 — Bổ sung hình tham chiếu và ghi đúng môi trường kiểm

Video hiện tại thể hiện demo trên trình duyệt desktop/studio. Đề nghị ghi rõ **“đã kiểm Dawn/Day/Dusk/Night trên studio/web preview”**. Nếu team đã kiểm trên native app khác, bổ sung tên app/build, thiết bị và dữ liệu đã chạy để đối chiếu.

Bộ tham chiếu cho revision cập nhật cần có:

- Cùng camera/góc nhìn cho Dawn, Day, Dusk, Night; ghi preset và cấu hình viewer.
- Toàn tòa, góc xiên nhìn rõ mái/mặt đứng, cận cửa/kính và chữ TASCO.
- Day: không có emissive; vùng BAKED và vùng vật liệu gốc liền kề không có ranh giới bất thường.
- Night: LED vàng ấm, chữ TASCO trắng; cửa/sảnh sáng đúng mask; không làm cả mặt kính hoặc khung cửa sáng ngoài ý đồ.
- Ảnh/video orbit có back-face culling và ảnh so sánh từng LOD.
- So sánh trước/sau chuyển lit nếu còn bản nguồn tương ứng.

Mobile phụ trách bằng chứng native iOS/Android theo phạm vi release và số đo hiệu năng. Team 3D duyệt hình dáng, vật liệu và ý đồ ánh sáng từ ảnh native do Mobile gửi lại.

### R6 — Bổ sung thông tin bàn giao để bảo trì asset

Không bắt buộc đổi sang một cây thư mục riêng, nhưng cần có nội dung tương đương:

- Delivery revision, source model/version, changelog và known limitations.
- Bảng mapping material ↔ mesh/primitive; surface type, emissive group, texture và UV set tương ứng.
- Thống kê mỗi LOD: vertex/triangle/primitive/material, kích thước/format/vai trò ảnh, bounds/height.
- Project và texture nguồn có thể chỉnh sửa, hoặc đường dẫn lưu trữ team Mobile/TA truy cập được; công cụ/phiên bản và thiết lập export/bake.
- Thông tin nguồn tài sản và quyền sử dụng/phân phối trong app; nếu đã có hồ sơ chung thì dẫn chiếu lại, không cần làm lại.
- Checksum cho toàn bộ file bàn giao cần đối chiếu, gồm cả video/hình tham chiếu nếu đi cùng gói. Video hiện chưa nằm trong `SHA256SUMS`.

## 4. Quy ước giữ ổn định trong lúc hai bên làm song song

Để revision 3D sau có thể cập nhật qua bundle mà không phải sửa lại app, đề nghị giữ các ý nghĩa sau. Đây là baseline tích hợp; Mobile sẽ ghi phiên bản contract kỹ thuật tương ứng, không đồng nghĩa mọi tính năng đã được renderer hỗ trợ hôm nay.

| Hạng mục | Baseline cần giữ |
|---|---|
| Hệ trục/đơn vị | glTF +X Đông, +Y lên, −Z Bắc, đơn vị mét |
| Điểm neo | GLB origin đặt tại anchor; các LOD dùng cùng anchor |
| Tasco hiện tại | lat=21.0156627, lon=105.7828616; heading=0, scale=1 |
| Vật liệu | Giữ tên/identity ổn định khi ý nghĩa không đổi; phân loại bằng metadata, không suy nhóm từ tên |
| Emissive | Giữ `emissive_group`, `emissiveFactor`, `emissiveTexture`, `texCoord`, `emissive_strength` nếu dùng |
| Kính | Nhận diện bằng `surface_type=glass`; tiếp tục opaque cho MVP |
| UV | Base/mask dùng UV theo contract; lightmap đọc UV1 khi texCoord=1; không thay bộ UV ngầm |
| LOD | Giữ identity gần/trung/xa và mapping z17/z16/z15 trong mẫu; ngưỡng chuyển cuối do Mobile xác nhận |
| Định dạng | GLB với geometry không Draco/meshopt và ảnh PNG/JPEG; extension mới cần thống nhất trước |
| Phần app quyết định | Gain theo preset, màu phản chiếu cuối, chuyển mode, shader và chính sách bóng |

**Lưu ý về anchor:** baker cũ tự căn tâm bounding box nên, nếu dùng cùng anchor trong gói mới, sẽ dịch model khoảng 3,73 m về Đông và 3,58 m về Bắc — tổng 5,17 m. Mobile/backend sẽ sửa quy ước này. Team không cần tự dời origin hoặc cộng/trừ lat/lon để bù lỗi baker. Nếu phát hiện vị trí/chiều cao nguồn thực sự sai, báo chênh lệch và căn cứ trước khi đổi.

Manifest GLB của team là danh mục đầu vào. Mobile/backend chịu trách nhiệm tạo manifest/bundle phân phối cho app và quản lý cache/LOD. Không yêu cầu team tự xuất LMK3 hoặc sửa manifest để giả làm bundle app.

Nếu cần đổi anchor, đơn vị, hướng, semantics nhóm vật liệu, bộ UV, cách đóng gói hoặc thêm extension/hiệu ứng mới, ghi rõ trong changelog và thống nhất contract trước. Tối ưu geometry, sửa normals hoặc thay ảnh trong contract hiện có không cần một vòng thiết kế lại toàn app.

## 5. Cách bàn giao revision tiếp theo

1. **Mobile triển khai với gói 10/11 hiện tại**, giữ các lỗi asset đã biết trong danh sách theo dõi. Đây là công việc tích hợp, chưa phải promote production.
2. **Team 3D có thể giao sớm revision sửa R1/R2 và bổ sung hồ sơ**, không phải đợi đủ budget LOD hoặc shadow policy. Ghi rõ mục nào xong/mục nào còn chờ.
3. Mỗi revision có tên/ID mới, checksum và changelog. Không thay byte file đã giao mà vẫn giữ cùng revision/hash/URL phát hành bất biến.
4. Manifest của revision phải chỉ đúng file/hash/size của bộ LOD tương ứng. Nếu chỉ giao delta, liệt kê rõ các file kế thừa từ revision nào để tránh trộn GLB, UV và lightmap khác bản.
5. Mobile kiểm dữ liệu, bake bundle mới, kiểm trên native và gửi lại ảnh/số đo. Team 3D cùng duyệt hình ảnh; lỗi thuộc asset thì sửa asset, lỗi pipeline/render thì Mobile/backend sửa.
6. Sau khi đạt nghiệm thu, phát hành version asset mới có khả năng rollback. Bản production hiện hành giữ nguyên trong quá trình thử.

Khi thay đổi chỉ nằm trong geometry/normals/texture/mask/lightmap của contract đã được app hỗ trợ, mục tiêu là cập nhật qua bundle/manifest mới, **không cần phát hành lại app chỉ để thay asset**. Nếu đổi contract hoặc thêm hiệu ứng renderer chưa hỗ trợ, hai bên đánh giá cập nhật app riêng; không cam kết mọi thay đổi tương lai đều chỉ cần thay file.

## 6. Tiêu chí chốt mẫu Tasco trước khi nhân rộng

| Nhóm | Điều kiện hoàn tất | Phụ trách chính |
|---|---|---|
| Dữ liệu | Đóng vấn đề winding/geometry, đủ metadata/checksum/nguồn và ảnh tham chiếu | Team 3D |
| Pipeline | Không mất semantics vật liệu, UV1, texture, anchor và LOD khi bake | Mobile/backend |
| Hình ảnh | Đúng bốn preset, mask/lightmap/kính; không hở/chồng/mất model khi đổi LOD/style | Hai bên |
| Bóng | Đúng policy và preset đã thống nhất; không lệch transform hoặc bóng kép | Hai bên |
| Hiệu năng | Đạt budget đo trên thiết bị thuộc phạm vi release; kiểm frame pacing và peak memory | Mobile |
| Phát hành | Version/hash đúng artifact được kiểm; cập nhật cache và rollback hoạt động | Mobile/backend |

Các đầu việc tích hợp trên không chuyển thành trách nhiệm team 3D phải sửa Go baker, shader native hoặc bảo đảm FPS toàn app. Ngược lại, việc Mobile bắt đầu tích hợp không đồng nghĩa các vấn đề geometry/hồ sơ đã được miễn nghiệm thu.

## 7. Đề nghị team phản hồi

Team phản hồi giúp các thông tin sau để phối hợp:

- Người phụ trách asset Tasco và người phối hợp phần export/bake.
- Kết quả kiểm R1/R2; nếu có giải thích khác cho finding, gửi geometry/ảnh đối chiếu.
- Dự kiến revision tiếp theo: nội dung sẽ sửa, mục còn chờ Mobile và thời gian bàn giao dự kiến.
- Khả năng cung cấp bộ ảnh, project/texture nguồn và hồ sơ ở R5/R6.
- Những thay đổi dự kiến có thể ảnh hưởng contract, nếu có.

Mobile sẽ cung cấp tiếp kết quả tích hợp native, budget đo trên thiết bị và cấu hình shadow thống nhất. Hai bên tiếp tục Tasco theo từng revision; chưa cần chờ hoàn thiện toàn bộ danh sách mới trao đổi bản sửa đầu tiên.

## Phụ lục — Tọa độ giúp tìm hai mặt R1

Tọa độ dưới đây ở **glTF world sau toàn bộ node transforms**, đơn vị mét, hệ +X Đông / +Y lên / −Z Bắc, trước khi baker cũ căn giữa. Không dùng trực tiếp như tọa độ local trong object Blender/SketchUp nếu object còn transform.

**Material:** `TM_FACADE_TT_02_TowerCharcoal_BAKED`  
**Tham chiếu:** GLB z17/z16 trong gói 10/11, face index 0-based trong primitive.

```text
Face 128 — diện tích xấp xỉ 2.7540 m²
A = (22.935941, 101.700005, 16.560306)
B = (22.300668,  94.275007, 15.762294)
C = (22.300668,  88.875008, 15.762295)

Face 137 — diện tích xấp xỉ 2.6775 m²
A = (22.300668, 88.875008, 15.762295)
B = (22.300668, 83.625003, 15.762297)
C = (22.935947, 57.225002, 16.560325)
```

Finding được tính bằng cách so normal hình học từ cross-product theo thứ tự index với trung bình vertex normals đã chuyển cùng hệ tọa độ. Cần đối chiếu mặt ngoài thực tế để quyết định sửa winding hay normals; không đảo cả model theo một finding cục bộ.

---

**Giới hạn kiểm tra hiện tại:** đã kiểm cấu trúc/dữ liệu GLB, ảnh, checksum và chạy Go baker; chưa nghiệm thu native trên thiết bị, chưa chạy full Khronos validator hoặc kiểm topology shadow bằng thư viện GIS. Nội dung này là phản hồi để triển khai song song, không phải biên bản đạt production.
