// "Kiểm tra ô H3" (tab Phân tích): has every H3 r8 cell of a pasted list got a building of the
// expected config_version? Works on report.cells (app/report.py cell_section), so changing the list
// or the version needs no new run. A cell missing from the file only shows up thanks to the list.

import { $, esc, fmtInt, fmtNum, loadJSON, saveJSON, section, toast } from "./util.js";

const LIST_KEY = "building-data-studio.h3-check.v1";
// An r8 index: mode 1, resolution 8, then the unused digits all set (21 one-bits at the end).
const R8 = /^88[0-9a-f]{7}[13579bdf]fffff$/;
const STATUS = {
  missing: { label: "Không có trong file", badge: "st-fail" },
  old: { label: "Chưa build", badge: "st-warn" },
  built: { label: "Đã build", badge: "st-pass" },
};
const ORDER = Object.keys(STATUS);

export function parseCells(text) {
  const tokens = [...new Set((text || "").toLowerCase().split(/[\s,;"'[\]()]+/).filter(Boolean))];
  return { cells: tokens.filter((t) => R8.test(t)), bad: tokens.filter((t) => !R8.test(t)) };
}

/** Rows to look at first come first: missing, not built, then built with the lowest share. An empty
 * list checks the cells of the file; otherwise the file's other cells go to `outside`. */
export function checkCells(fileCells, list, expected) {
  const byCell = new Map(fileCells.map((c) => [c.cell, c]));
  const row = (cell) => {
    const c = byCell.get(cell);
    if (!c) return { cell, status: "missing", count: 0, hit: 0, pct: 0, top: null };
    const hit = c.versions.find(([v]) => v === expected)?.[1] ?? 0;
    return { cell, status: hit ? "built" : "old", count: c.count, hit, pct: (100 * hit) / c.count, top: c.versions[0][0] };
  };
  const sort = (rows) => rows.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.pct - b.pct || a.cell.localeCompare(b.cell));
  const wanted = new Set(list);
  const rows = sort((list.length ? list : [...byCell.keys()]).map(row));
  const outside = list.length ? sort([...byCell.keys()].filter((c) => !wanted.has(c)).map(row)) : [];
  const counts = { missing: 0, old: 0, built: 0 };
  rows.forEach((r) => { counts[r.status] += 1; });
  return { rows, outside, counts, todo: rows.filter((r) => r.status !== "built").map((r) => r.cell) };
}

export function toCsv({ rows, outside }, expected) {
  const cell = (v) => (/[",\r\n]/.test(String(v ?? "")) ? `"${String(v).replaceAll('"', '""')}"` : String(v ?? ""));
  const line = (inList) => (r) => [r.cell, STATUS[r.status].label, expected, r.hit, r.count, r.pct.toFixed(2), r.top, inList].map(cell).join(",");
  const head = "h3_r8,trang_thai,version_mong_doi,building_dung_version,building_active,ti_le_pct,version_nhieu_nhat,trong_danh_sach";
  return `\ufeff${[head, ...rows.map(line("co")), ...outside.map(line("khong"))].join("\r\n")}\r\n`; // BOM: Excel reads UTF-8
}

const label = (v) => v ?? "(trống)";

function table(rows) {
  const body = rows.map((r) => `<tr><td><code>${r.cell}</code></td>
    <td><span class="badge ${STATUS[r.status].badge}">${STATUS[r.status].label}</span></td>
    <td class="n">${r.count ? `${fmtInt(r.hit)} / ${fmtInt(r.count)}` : "—"}</td><td class="n">${r.count ? `${fmtNum(r.pct, 1)}%` : "—"}</td>
    <td>${r.count ? `<code>${esc(label(r.top))}</code>` : "—"}</td></tr>`).join("");
  return `<div class="tbl-wrap scroll-y"><table><thead><tr><th>Ô H3 r8</th><th>Trạng thái</th><th class="n">Bản mong đợi / active</th><th class="n">%</th><th>Version nhiều nhất</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

/** Draw the check into `box`. `picked` is kept by the caller: the report is redrawn while a job runs. */
export function mountH3Check(box, { cells, versions, name, picked = {} }) {
  const text = loadJSON(LIST_KEY).text || "";
  picked.index ??= 0; // versions.rows: newest build first
  const options = versions.rows.map((r, i) => `<option value="${i}" ${i === picked.index ? "selected" : ""}>${esc(label(r.value))}</option>`).join("");
  const notes = [`${fmtInt(cells.active)} building active, nằm trên ${fmtInt(cells.cells.length)} ô`,
    cells.retired ? `bỏ qua ${fmtInt(cells.retired)} building retired` : "",
    cells.unplaced ? `${fmtInt(cells.unplaced)} building không có geometry` : ""].filter(Boolean).join(" · ");
  box.innerHTML = section("Kiểm tra ô H3 r8", notes, `
    <div class="h3-check">
      <label class="field"><span>Version mong đợi</span><select id="h3Version">${options}</select></label>
      <p class="hint">Không thấy version bạn chờ ở đây nghĩa là chưa building nào trong file có version đó.</p>
      <details ${text ? "" : "open"}><summary>Danh sách ô cần kiểm tra: <b id="h3Count"></b></summary>
        <textarea id="h3List" rows="6" spellcheck="false" aria-label="Danh sách ô H3 r8" placeholder="Dán mã ô H3 r8, cách nhau bằng dấu phẩy, khoảng trắng hoặc xuống dòng">${esc(text)}</textarea></details>
      <div id="h3Result" aria-live="polite"></div>
    </div>`);

  const draw = () => {
    const { cells: list, bad } = parseCells($("#h3List").value);
    const expected = versions.rows[picked.index].value;
    const res = checkCells(cells.cells, list, expected);
    const { missing, old, built } = res.counts;
    const n = res.rows.length;
    $("#h3Count").textContent = list.length ? `${fmtInt(list.length)} ô` : "chưa có";
    const verdict = res.todo.length ? `Còn sót ${fmtInt(res.todo.length)} / ${fmtInt(n)} ô` : `Đủ ${fmtInt(n)} / ${fmtInt(n)} ô đã build`;
    $("#h3Result").innerHTML = (bad.length ? `<div class="alert bad"><span class="icon">!</span><div>${fmtInt(bad.length)} mã không phải ô H3 r8, không được kiểm tra: ${esc(bad.slice(0, 10).join(", "))}${bad.length > 10 ? "…" : ""}</div></div>` : "")
      + (list.length ? "" : `<div class="alert warn"><span class="icon">!</span><div>Chưa có danh sách ô: chỉ xét các ô có trong file, không phát hiện được ô bị thiếu hẳn.</div></div>`)
      + `<div class="base-count">${verdict}</div>
      <p class="hint">Đã build ${fmtInt(built)} · Chưa build ${fmtInt(old)}${list.length ? ` · Không có trong file ${fmtInt(missing)}` : ""}. Ô tính là đã build khi có ít nhất 1 building active ở version mong đợi; ô có % thấp nên soi lại.</p>
      <div class="btn-row">${res.todo.length ? `<button class="btn small" type="button" id="h3Copy">Copy ${fmtInt(res.todo.length)} ô còn sót</button>` : ""}
        <button class="btn small" type="button" id="h3Csv">Tải CSV</button></div>
      ${table(res.rows)}
      ${res.outside.length ? `<details><summary>${fmtInt(res.outside.length)} ô có trong file nhưng ngoài danh sách</summary>${table(res.outside)}</details>` : ""}`;
    $("#h3Copy")?.addEventListener("click", async () => {
      const out = res.todo.join("\n");
      try { await navigator.clipboard.writeText(out); toast(`Đã copy ${res.todo.length} ô.`); }
      catch { window.prompt("Trình duyệt chặn clipboard, copy thủ công:", res.todo.join(",")); }
    });
    $("#h3Csv").addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([toCsv(res, label(expected))], { type: "text/csv" }));
      a.download = `${name}_kiem-tra-h3.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  };
  $("#h3Version").addEventListener("change", (e) => { picked.index = Number(e.target.value); draw(); });
  $("#h3List").addEventListener("input", (e) => { saveJSON(LIST_KEY, { text: e.target.value }); draw(); });
  draw();
}
