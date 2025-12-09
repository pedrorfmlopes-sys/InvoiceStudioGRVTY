// ===== FILE: server/extractors.js =====
// A+B: edição inline + swap já suportados; integração de templates Teacher na extração via IA (prioridade de campos).

const ExcelJS = require("exceljs");
const path = require("path");
const fs = require("fs");

// ---------- Utils ----------
const SUPPLIER_PATTERNS = [/NICOLAZZI/i, /DVTKB/i, /OFFICINA/i, /RAGNO/i, /BETTE/i];
const s = (v) => String(v ?? "").trim();
const normInvoice = (v) => s(v).replace(/^[:\-#\s]+/, "");
function normDate(v) {
  const t = s(v); if (!t) return "";
  const iso = t.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2,"0")}-${iso[3].padStart(2,"0")}`;
  const pt = t.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (pt) { const y = pt[3].length===2 ? `20${pt[3]}` : pt[3]; return `${y}-${pt[2].padStart(2,"0")}-${pt[1].padStart(2,"0")}`; }
  return t;
}
function normMoney(v) {
  let t = s(v).replace(/[€$]/g,"").replace(/\s/g,"");
  if (!t) return "";
  if (t.includes(".") && t.includes(",")) t = t.replace(/\./g,"").replace(",",".");
  else if (t.includes(",") && !t.includes(".")) t = t.replace(",",".");
  t = t.replace(/[^0-9.\-]/g,"");
  return t;
}
const normQty = (v) => s(v).replace(",",".").replace(/[^0-9.\-]/g,"");
function normDisc(v){ let t=s(v).replace("%","").replace(",","."); if(!t) return ""; const n=parseFloat(t); if(Number.isNaN(n)) return ""; return n>1?String(n):String((n*100).toFixed(2)); }
function detectSupplier(text){ for (const rx of SUPPLIER_PATTERNS) if (rx.test(text)) return rx.source.replace(/\\|i/g,"").replace(/\//g,""); return "DESCONHECIDO"; }
function sumSafe(v){
  let t = String(v ?? "").trim().replace(/[€$]/g,"").replace(/\s/g,"");
  if (!t) return 0;
  if (t.includes(".") && t.includes(",")) t = t.replace(/\./g,"").replace(",",".");
  else if (t.includes(",") && !t.includes(".")) t = t.replace(",",".");
  t = t.replace(/[^0-9.\-]/g,"");
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : 0;
}

// ---------- Regex ----------
function regexExtractHeader(text){
  const supplier = detectSupplier(text);
  const inv = text.match(/(?:Fatura|Factura|Invoice|N[ºo]\s*[:\-]?)\s*([A-Z0-9][A-Z0-9\-\/\.]{3,})/i)?.[1] || "";
  const date = text.match(/\b(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})\b/)?.[1] || "";
  const total = text.match(/(?:Total(?:\s+Geral)?|Valor\s*Total)[^\n\r]{0,20}?([€$]?\s*\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})?)/i)?.[1] || "";
  const cust = text.match(/(?:Cliente|Customer|Bill\s*To)[:\s\n]+([^\n\r]{3,120})/i)?.[1] || "";
  const due  = text.match(/(?:Vencimento|Due\s*Date)[:\s]*([0-9\/\-\s]{6,12})/i)?.[1] || "";
  const ship = text.match(/(?:Portes|Transporte|Shipping|Frete)[^\n\r]{0,20}?([€$]?\s*\d{1,3}(?:[.,]\d{2})?)/i)?.[1] || "";
  return { supplier:s(supplier), invoice:normInvoice(inv), date:normDate(date), total:normMoney(total), customer:s(cust), due_date:normDate(due), shipping:normMoney(ship) };
}
function regexExtractItems(text){
  const items=[]; const lines=text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  for(const ln of lines){
    const m=ln.match(/^([A-Z0-9\-\._]{3,})\s+(.{3,60}?)\s+(\d+(?:[.,]\d+)?)\s+([€$]?\s*\d+(?:[.,]\d+)?)\s+(?:([0-9.,%]+)\s*)?([€$]?\s*\d+(?:[.,]\d+)?)$/);
    if(m){ const unit=normMoney(m[4]); const total=normMoney(m[6]); items.push({ref:s(m[1]),description:s(m[2]),qty:normQty(m[3]),discount_pct:normDisc(m[5]||""),pvp:unit,final_price:total,price_basis:unit?"pvp":"custo"});}
  } return items;
}

// ---------- Templates (Teacher) helpers ----------
const TPL_DIR = path.join(process.cwd(), "data", "templates");
function listTemplatesSync(){
  try{
    if (!fs.existsSync(TPL_DIR)) return [];
    return fs.readdirSync(TPL_DIR).filter(f=>f.endsWith(".json")).map(f=>{
      const j = JSON.parse(fs.readFileSync(path.join(TPL_DIR,f),"utf8"));
      return { name:j.name||f.replace(/\.json$/,""), fields:[...new Set((j.regions||[]).map(r=>String(r.field||"").trim()).filter(Boolean))] };
    });
  }catch{ return []; }
}
function findTemplateForSupplier(supplier){
  const name = String(supplier||"").toLowerCase();
  if (!name) return null;
  const all = listTemplatesSync();
  return all.find(t => t.name.toLowerCase().includes(name)) || null;
}

// ---------- IA ----------
async function aiExtractIfPossible(text, openai, template){
  if(!openai) return null;

  const mandatoryFields = (template?.fields||[]).map(f=>f.toLowerCase());
  const knownHeader = ["supplier","invoice","date","total","customer","due_date","shipping"];
  const extra = mandatoryFields.filter(f => !knownHeader.includes(f)).slice(0,8); // evitar prompt gigante

  const system=[
    "Extrai dados de faturas e responde EXCLUSIVAMENTE com JSON válido:",
    '{ "header": { "supplier": string, "invoice": string, "date": string, "total": string, "customer": string, "due_date": string, "shipping": string },',
    '  "items": [ { "ref": string, "description": string, "qty": string, "discount_pct": string, "pvp": string, "final_price": string, "price_basis": "pvp"|"custo" } ] }',
    "Datas: YYYY-MM-DD; números com ponto; sem símbolo de moeda; desconhecido=''.",
    (mandatoryFields.length ? `Prioriza preencher corretamente estes campos: ${mandatoryFields.join(", ")}.` : ""),
    (extra.length ? `Se existirem estes campos adicionais, inclui-os dentro de header (se fizer sentido): ${extra.join(", ")}.` : "")
  ].filter(Boolean).join("\n");

  const user=`---\n${text.slice(0,15000)}\n---`;
  try{
    const resp=await openai.chat.completions.create({
      model:process.env.OPENAI_MODEL||"gpt-4o-mini",
      temperature:0,
      messages:[{role:"system",content:system},{role:"user",content:user}],
      response_format:{type:"json_object"}
    });
    const content=resp.choices?.[0]?.message?.content?.trim()||"{}";
    return JSON.parse(content);
  }catch{return null;}
}
function mergeHeader(aiHdr, rxHdr, text){
  const supplier=s(aiHdr?.supplier)||rxHdr.supplier||detectSupplier(text);
  return { supplier, invoice:normInvoice(aiHdr?.invoice||rxHdr.invoice), date:normDate(aiHdr?.date||rxHdr.date), total:normMoney(aiHdr?.total||rxHdr.total), customer:s(aiHdr?.customer||rxHdr.customer), due_date:normDate(aiHdr?.due_date||rxHdr.due_date), shipping:normMoney(aiHdr?.shipping||rxHdr.shipping) };
}
function mergeItems(aiItems, rxItems){
  const src=(Array.isArray(aiItems)&&aiItems.length)?aiItems:rxItems;
  return (src||[]).map(it=>({ ref:s(it.ref), description:s(it.description), qty:normQty(it.qty), discount_pct:normDisc(it.discount_pct), pvp:normMoney(it.pvp), final_price:normMoney(it.final_price||it.total), price_basis:it.price_basis==="custo"?"custo":"pvp" }));
}
async function extractFields(text, openai){
  const rxH=regexExtractHeader(text);
  const rxI=regexExtractItems(text);

  // Template por fornecedor (se houver)
  const template = findTemplateForSupplier(rxH.supplier);

  // IA com reforço de campos (se possível)
  const ai=await aiExtractIfPossible(text, openai, template);

  const header=mergeHeader(ai?.header, rxH, text);
  const items=mergeItems(ai?.items, rxI);

  return { header, items };
}

// ---------- Excel ----------
let CURRENT_DIR = path.join(process.cwd(), process.env.EXCEL_DIR||"data");
let CURRENT_FILENAME = process.env.EXCEL_FILENAME||"invoices.xlsx";
const SHEET_FAT = "Faturas";
function sanitizeFilename(name){ const base=String(name||"").replace(/[^A-Za-z0-9_\-\.]/g,"_").slice(0,100)||"invoices.xlsx"; return base.endsWith(".xlsx")?base:`${base}.xlsx`; }
function sanitizeDir(dir){ const d=path.resolve(process.cwd(), dir||"data"); if(!d.startsWith(process.cwd())) return path.join(process.cwd(),"data"); return d; }
function getExcelPath(){ const dir=sanitizeDir(CURRENT_DIR); if(!fs.existsSync(dir)) fs.mkdirSync(dir,{recursive:true}); const filename=sanitizeFilename(CURRENT_FILENAME); return path.join(dir, filename); }
async function setExcelPath({dir,filename}={}){ if(dir) CURRENT_DIR=sanitizeDir(dir); if(filename) CURRENT_FILENAME=sanitizeFilename(filename); if(!fs.existsSync(CURRENT_DIR)) fs.mkdirSync(CURRENT_DIR,{recursive:true}); await ensureExcel(); }
function safeSheetName(name){ let n=s(name).replace(/[\[\]\:\*\?\/\\]/g," ")||"DESCONHECIDO"; if(n.length>31) n=n.slice(0,31); return n; }
async function ensureExcel(){
  const file=getExcelPath(); const wb=new ExcelJS.Workbook();
  if(fs.existsSync(file)) await wb.xlsx.readFile(file);
  let f=wb.getWorksheet(SHEET_FAT);
  if(!f){ f=wb.addWorksheet(SHEET_FAT); f.getRow(1).values=["Fornecedor","Fatura","Data","Total","Cliente","Vencimento","Portes"]; }
  else { const want=["Fornecedor","Fatura","Data","Total","Cliente","Vencimento","Portes"]; const got=(f.getRow(1).values||[]).slice(1).map(String); if(JSON.stringify(want)!==JSON.stringify(got)) f.getRow(1).values=want; }
  await wb.xlsx.writeFile(file);
}
async function ensureSupplierSheet(wb, supplier){
  const sn=safeSheetName(supplier);
  let ws=wb.getWorksheet(sn);
  if(!ws){ ws=wb.addWorksheet(sn); ws.getRow(1).values=["Fatura","#","Ref","Descrição","Qtd","Desconto%","PVP","PreçoFinal","Base"]; }
  else { const want=["Fatura","#","Ref","Descrição","Qtd","Desconto%","PVP","PreçoFinal","Base"]; const got=(ws.getRow(1).values||[]).slice(1).map(String); if(JSON.stringify(want)!==JSON.stringify(got)) ws.getRow(1).values=want; }
  return ws;
}
function headerToRow(h){
  return { Fornecedor: s(h.supplier||""), Fatura:s(h.invoice||""), Data:s(h.date||""), Total:s(h.total||""), Cliente:s(h.customer||""), Vencimento:s(h.due_date||""), Portes:s(h.shipping||"") }
}
function rowToHeader(r){
  return { supplier:s(r.Fornecedor), invoice:s(r.Fatura), date:s(r.Data), total:s(r.Total), customer:s(r.Cliente), due_date:s(r.Vencimento), shipping:s(r.Portes) }
}
async function appendRow(extracted){
  await ensureExcel();
  const normRow = applyNormalizations(headerToRow(extracted.header||{}));
  const H = rowToHeader(normRow);

  const file=getExcelPath(); const wb=new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
  const supplier=H.supplier||"DESCONHECIDO"; const f=wb.getWorksheet(SHEET_FAT);

  let exists=false; for(let i=2;i<=f.rowCount;i++){ const inv=f.getCell(i,2).value; if(inv && String(inv).trim()===H.invoice){ exists=true; break; } }
  if(!exists){ f.addRow([supplier,H.invoice||"",H.date||"",H.total||"",H.customer||"",H.due_date||"",H.shipping||""]); }

  const supSheet=await ensureSupplierSheet(wb, supplier);
  let idx=1; for(const it of (extracted.items||[])){
    supSheet.addRow([ H.invoice||"", idx++, it.ref||"", it.description||"", it.qty||"", it.discount_pct||"", it.pvp||"", it.final_price||"", it.price_basis||"pvp"]);
  }
  await wb.xlsx.writeFile(file);
  return { appended:!exists, itemsAppended:(extracted.items||[]).length, supplierSheet:safeSheetName(supplier), excelPath:file };
}

// ---------- Normalizações ----------
const NORMAL_PATH = path.join(process.cwd(), "data", "normalization.json");
function loadNorm() { try { return JSON.parse(fs.readFileSync(NORMAL_PATH,"utf8")); } catch { return { suppliers:{}, customers:{} }; } }
function saveNorm(norm) { const dir=path.dirname(NORMAL_PATH); if(!fs.existsSync(dir)) fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(NORMAL_PATH, JSON.stringify(norm,null,2),"utf8"); }
function listAliases(){ return loadNorm(); }
function upsertAlias(type, alias, canonical){
  const norm = loadNorm();
  if(type!=="suppliers" && type!=="customers") throw new Error("type inválido");
  norm[type][s(alias)] = s(canonical);
  saveNorm(norm);
  return norm;
}
function deleteAlias(type, alias){
  const norm = loadNorm();
  if(type!=="suppliers" && type!=="customers") throw new Error("type inválido");
  delete norm[type][s(alias)];
  saveNorm(norm);
  return norm;
}
function applyNormalizations(row){
  const norm = loadNorm();
  const sup = s(row.Fornecedor||row.supplier||"");
  const cli = s(row.Cliente||row.customer||"");
  if (sup && norm.suppliers[sup]) row.Fornecedor = norm.suppliers[sup];
  if (cli && norm.customers[cli]) row.Cliente    = norm.customers[cli];
  return row;
}

// ---------- Audit ----------
const AUDIT_PATH = path.join(process.cwd(), "data", "audit.jsonl");
function writeAudit(entry){
  const dir = path.dirname(AUDIT_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir,{recursive:true});
  const rec = { ts: new Date().toISOString(), ...entry };
  fs.appendFileSync(AUDIT_PATH, JSON.stringify(rec) + "\n", "utf8");
}
function getAudit({invoice, limit=200}={}){
  try{
    const lines = fs.readFileSync(AUDIT_PATH,"utf8").trim().split(/\r?\n/).filter(Boolean).reverse();
    const out=[];
    for(const ln of lines){
      try{
        const obj = JSON.parse(ln);
        if (invoice && s(obj.invoice)!==s(invoice)) continue;
        out.push(obj);
        if (out.length>=limit) break;
      }catch{}
    }
    return out;
  }catch{ return []; }
}

// ---------- Explorar / Editar ----------
async function readWorkbook(){
  await ensureExcel();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(getExcelPath());
  return wb;
}
function sheetRowToObj(row){
  const vals = (row.values||[]).slice(1);
  return { Fornecedor: s(vals[0]||""), Fatura: s(vals[1]||""), Data: s(vals[2]||""), Total: s(vals[3]||""), Cliente: s(vals[4]||""), Vencimento: s(vals[5]||""), Portes: s(vals[6]||"") };
}
async function listFaturas(filters={}){
  const wb = await readWorkbook();
  const f = wb.getWorksheet(SHEET_FAT);
  const out=[];
  for(let i=2;i<=f.rowCount;i++){
    const obj = sheetRowToObj(f.getRow(i));
    applyNormalizations(obj);
    if (filters.fornecedor && !obj.Fornecedor.toLowerCase().includes(s(filters.fornecedor).toLowerCase())) continue;
    if (filters.cliente    && !obj.Cliente.toLowerCase().includes(s(filters.cliente).toLowerCase())) continue;
    if (filters.q && !(obj.Fatura.toLowerCase().includes(s(filters.q).toLowerCase()))) continue;
    if (filters.totalMin && (sumSafe(obj.Total) < parseFloat(filters.totalMin))) continue;
    if (filters.totalMax && (sumSafe(obj.Total) > parseFloat(filters.totalMax))) continue;
    if (filters.dateFrom && obj.Data && obj.Data < filters.dateFrom) continue;
    if (filters.dateTo   && obj.Data && obj.Data > filters.dateTo) continue;
    out.push(obj);
  }
  return out;
}
async function moveRowsForInvoice(wb, oldSupplier, newSupplier, invoice){
  if (s(oldSupplier) === s(newSupplier)) return;
  const oldWs = wb.getWorksheet(safeSheetName(oldSupplier));
  const newWs = await ensureSupplierSheet(wb, newSupplier);
  if (!oldWs) return;
  const toMove=[];
  for(let i=2;i<=oldWs.rowCount;i++){
    const inv = s(oldWs.getCell(i,1).value||"");
    if(inv === s(invoice)) toMove.push(i);
  }
  toMove.forEach((rIdx) => {
    const r = oldWs.getRow(rIdx);
    const vals = r.values.slice(1);
    newWs.addRow(vals);
  });
  toMove.reverse().forEach(rIdx => oldWs.spliceRows(rIdx,1));
}
async function updateFatura(invoice, patch, actor="system"){
  const wb = await readWorkbook();
  const f = wb.getWorksheet(SHEET_FAT);
  let foundRowIdx = -1;
  let rowObj = null;
  for(let i=2;i<=f.rowCount;i++){
    const obj = sheetRowToObj(f.getRow(i));
    if (s(obj.Fatura) === s(invoice)) { foundRowIdx = i; rowObj=obj; break; }
  }
  if (foundRowIdx === -1) throw new Error("Fatura não encontrada");

  const before = { ...rowObj };
  if (patch.Data) patch.Data = normDate(patch.Data);
  if (patch.Total) patch.Total = normMoney(patch.Total);

  const beforeSupplier = rowObj.Fornecedor;
  const newObj = applyNormalizations({ ...rowObj, ...patch });

  const row = f.getRow(foundRowIdx);
  row.values = [, newObj.Fornecedor, newObj.Fatura, newObj.Data, newObj.Total, newObj.Cliente, newObj.Vencimento, newObj.Portes ];
  row.commit();

  if (s(beforeSupplier) !== s(newObj.Fornecedor)) {
    await moveRowsForInvoice(wb, beforeSupplier, newObj.Fornecedor, newObj.Fatura);
  }

  await wb.xlsx.writeFile(getExcelPath());
  writeAudit({ action:"update", invoice: invoice, actor, before, after:newObj });
  return newObj;
}
async function swapCells(invoice, fromKey, toKey, mode="swap", actor="system"){
  const valid = new Set(["Fornecedor","Fatura","Data","Total","Cliente","Vencimento","Portes"]);
  if(!valid.has(fromKey) || !valid.has(toKey)) throw new Error("Campos inválidos");
  const wb = await readWorkbook();
  const f = wb.getWorksheet(SHEET_FAT);
  let idx=-1, obj=null;
  for(let i=2;i<=f.rowCount;i++){
    const o = sheetRowToObj(f.getRow(i));
    if(s(o.Fatura)===s(invoice)){ idx=i; obj=o; break; }
  }
  if(idx===-1) throw new Error("Fatura não encontrada");

  const before = { ...obj };
  const fromVal = obj[fromKey];
  const toVal = obj[toKey];

  if (mode==="swap") {
    obj[fromKey]=toVal; obj[toKey]=fromVal;
  } else if (mode==="overwrite") {
    obj[toKey]=fromVal;
  } else if (mode==="move") {
    obj[toKey]=fromVal; obj[fromKey]="";
  } else {
    throw new Error("mode inválido");
  }

  if (fromKey==="Data"||toKey==="Data") obj.Data = normDate(obj.Data);
  if (fromKey==="Total"||toKey==="Total") obj.Total = normMoney(obj.Total);

  const row=f.getRow(idx);
  const beforeSupplier = row.getCell(1).value;
  row.values = [, obj.Fornecedor, obj.Fatura, obj.Data, obj.Total, obj.Cliente, obj.Vencimento, obj.Portes ];
  row.commit();

  if (s(beforeSupplier)!==s(obj.Fornecedor)) {
    await moveRowsForInvoice(wb, beforeSupplier, obj.Fornecedor, obj.Fatura);
  }

  await wb.xlsx.writeFile(getExcelPath());
  writeAudit({ action:"swap", invoice, actor, mode, fromKey, toKey, before, after:obj });
  return obj;
}

// ---------- Snapshots ----------
function snapshotDir(){ return path.dirname(getExcelPath()); }
function snapshotName(){
  const p = getExcelPath();
  const base = path.basename(p, ".xlsx");
  const stamp = new Date().toISOString().replace(/[-:T]/g,"").slice(0,15);
  return `${base}-snap-${stamp}.xlsx`;
}
function listSnapshots(){
  const dir = snapshotDir();
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(f=>/-snap-\d{12,}\.xlsx$/i.test(f));
  return files.map(f=>{
    const stat = fs.statSync(path.join(dir,f));
    return { name:f, size:stat.size, mtime:stat.mtimeMs };
  }).sort((a,b)=>b.mtime-a.mtime);
}
function createSnapshot(){
  const src = getExcelPath();
  if (!fs.existsSync(src)) throw new Error("Excel não existe para snapshot");
  const out = path.join(snapshotDir(), snapshotName());
  fs.copyFileSync(src, out);
  return { ok:true, file: out };
}
function restoreSnapshot(name){
  const dir = snapshotDir();
  const src = path.join(dir, name);
  if (!fs.existsSync(src)) throw new Error("Snapshot não encontrado");
  const dest = getExcelPath();
  fs.copyFileSync(src, dest);
  return { ok:true, file: dest };
}

// ---------- Relatórios ----------
async function reportSuppliers(filters={}){
  const rows = await listFaturas(filters);
  const m = new Map();
  rows.forEach(r=>{
    const k = r.Fornecedor || "DESCONHECIDO";
    const acc = m.get(k)||{count:0,sum:0};
    acc.count++; acc.sum += sumSafe(r.Total);
    m.set(k,acc);
  });
  return Array.from(m, ([Fornecedor,{count,sum}])=>({Fornecedor,count, sum: Number(sum)}));
}
async function reportMonthly(filters={}){
  const rows = await listFaturas(filters);
  const m = new Map();
  rows.forEach(r=>{
    const ym = (r.Data||"").slice(0,7)||"----";
    const acc = m.get(ym)||{count:0,sum:0};
    acc.count++; acc.sum += sumSafe(r.Total);
    m.set(ym,acc);
  });
  return Array.from(m, ([month,{count,sum}])=>({month,count, sum: Number(sum)})).sort((a,b)=>a.month.localeCompare(b.month));
}
async function reportCustomers(filters={}){
  const rows = await listFaturas(filters);
  const m = new Map();
  rows.forEach(r=>{
    const k = r.Cliente || "—";
    const acc = m.get(k)||{count:0,sum:0};
    acc.count++; acc.sum += sumSafe(r.Total);
    m.set(k,acc);
  });
  return Array.from(m, ([Cliente,{count,sum}])=>({Cliente,count, sum: Number(sum)}));
}
function toCSV(rows){
  const head = ["Fornecedor","Fatura","Data","Total","Cliente","Vencimento","Portes"];
  const esc = (v)=>`"${String(v??"").replace(/"/g,'""')}"`;
  const body = rows.map(r=> head.map(k=>esc(r[k])).join(",")).join("\n");
  return head.join(",")+"\n"+body;
}
async function exportCSV(filters={}){ const rows = await listFaturas(filters); return toCSV(rows); }
async function exportReportsXlsx(filters={}){
  const [suppliers, monthly, customers] = await Promise.all([
    reportSuppliers(filters), reportMonthly(filters), reportCustomers(filters)
  ]);
  const wb = new ExcelJS.Workbook();
  wb.creator = "Invoice Studio"; wb.created = new Date();

  const ws1 = wb.addWorksheet("Fornecedores"); ws1.addRow(["Fornecedor","Faturas","Total"]);
  suppliers.forEach(r=> ws1.addRow([r.Fornecedor, r.count, r.sum])); ws1.addRow(["TOTAL","",suppliers.reduce((a,x)=>a+Number(x.sum||0),0)]);

  const ws2 = wb.addWorksheet("Mensal"); ws2.addRow(["Mês","Faturas","Total"]);
  monthly.forEach(r=> ws2.addRow([r.month, r.count, r.sum])); ws2.addRow(["TOTAL","",monthly.reduce((a,x)=>a+Number(x.sum||0),0)]);

  const ws3 = wb.addWorksheet("Clientes"); ws3.addRow(["Cliente","Faturas","Total"]);
  customers.forEach(r=> ws3.addRow([r.Cliente, r.count, r.sum])); ws3.addRow(["TOTAL","",customers.reduce((a,x)=>a+Number(x.sum||0),0)]);

  ;[ws1,ws2,ws3].forEach(ws=>{
    ws.getRow(1).font = { bold:true };
    ws.columns = ws.columns.map((c,i)=>({ ...c, width:[30,12,16][i]||18 }));
    const last=ws.lastRow.number; ws.getCell(last,1).font={bold:true}; ws.getCell(last,3).font={bold:true};
  });
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}
async function exportFilteredXlsx(filters={}){
  const rows = await listFaturas(filters);
  const wb = new ExcelJS.Workbook(); wb.creator="Invoice Studio"; wb.created=new Date();
  const ws = wb.addWorksheet("Detalhe");
  const head = ["Fornecedor","Fatura","Data","Total","Cliente","Vencimento","Portes"];
  ws.addRow(head); rows.forEach(r=> ws.addRow(head.map(k=>r[k])));
  const sum = rows.reduce((a,x)=> a + Number(sumSafe(x.Total)), 0);
  ws.addRow(["TOTAL","", "", sum, "", "", ""]);
  ws.getRow(1).font={bold:true}; ws.columns=head.map((_,i)=>({width:[28,18,12,14,28,14,12][i]||16}));
  const last=ws.lastRow.number; ws.getCell(last,1).font={bold:true}; ws.getCell(last,4).font={bold:true};
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

module.exports = {
  extractFields,
  getExcelPath, setExcelPath, ensureExcel,
  appendRow, listFaturas, updateFatura, swapCells,
  listAliases, upsertAlias, deleteAlias,
  getAudit,
  listSnapshots, createSnapshot, restoreSnapshot,
  reportSuppliers, reportMonthly, reportCustomers,
  exportCSV, exportReportsXlsx, exportFilteredXlsx,
  sumSafe
};
