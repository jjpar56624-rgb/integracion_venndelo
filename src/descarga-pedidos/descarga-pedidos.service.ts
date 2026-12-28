import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailService } from '../mail/mail.service';
import { drive_v3, google, sheets_v4 } from 'googleapis';
import * as ExcelJS from 'exceljs';
import { chromium } from 'playwright';
import { firstValueFrom } from 'rxjs';
import { Readable } from 'stream';

interface TiendaConfig {
  nombre: string;
  webEmail: string;
  webPassword: string;
  driveFolderId: string;
  storeName: string; // nombre en la pantalla "Selecciona tu tienda"
}

interface ArchivoProcessado {
  tienda: string;
  buffer: Buffer;
  nombre: string;
}

export interface ResultadoTienda {
  tienda: string;
  ok: boolean;
  enlace?: string;
  error?: string;
}

export interface ResultadoDescarga {
  resultados: ResultadoTienda[];
  duracion: string;
}

const EXCEL = {
  hojaItems: 'Items',
  hojaDetalle: 'Detalle de ordenes',
  colPinItems: 1,   // col A
  colUnidades: 7,   // col G
  colPinDetalle: 1, // col A
  colTotalItems: 9, // col I
};

@Injectable()
export class DescargaPedidosService implements OnModuleInit {
  private readonly logger = new Logger(DescargaPedidosService.name);
  private drive: drive_v3.Drive;
  private sheets: sheets_v4.Sheets;

  constructor(
    private readonly configService: ConfigService,
    private readonly httpService: HttpService,
    private readonly mailService: MailService,
  ) {}

  onModuleInit() {
    const auth = this.buildGoogleAuth([
      'https://www.googleapis.com/auth/drive',
      'https://www.googleapis.com/auth/spreadsheets',
    ]);
    this.drive = google.drive({ version: 'v3', auth });
    this.sheets = google.sheets({ version: 'v4', auth });
    this.logger.log('Google Drive + Sheets inicializados');
  }

  // ─── Endpoint principal ───────────────────────────────────────────────────

  async ejecutar(): Promise<ResultadoDescarga> {
    const inicio = Date.now();
    this.logger.log('▶ Iniciando descarga de pedidos');

    const tiendas = this.getTiendas();
    const resultados: ResultadoTienda[] = [];
    const archivosProcessados: ArchivoProcessado[] = [];

    for (const tienda of tiendas) {
      this.logger.log(`── Tienda: ${tienda.nombre}`);
      try {
        const rawBuffer = await this.descargarPedidos(tienda);
        const { buffer, nombre } = await this.procesarExcel(rawBuffer, tienda);
        const enlace = await this.subirADrive(buffer, nombre, tienda.driveFolderId);

        this.logger.log(`✔ ${tienda.nombre} subido: ${enlace}`);
        archivosProcessados.push({ tienda: tienda.nombre, buffer, nombre });
        resultados.push({ tienda: tienda.nombre, ok: true, enlace });
      } catch (err) {
        this.logger.error(`✘ ${tienda.nombre}: ${err.message}`);
        resultados.push({ tienda: tienda.nombre, ok: false, error: err.message });
      }
    }

    // Solo con todas las tiendas: un consolidado parcial borraría los datos de la que falló
    if (archivosProcessados.length < tiendas.length) {
      const error = 'No se actualizó: falló al menos una tienda (se conservan los datos anteriores)';
      this.logger.warn(`Consolidado: ${error}`);
      resultados.push({ tienda: 'Consolidado', ok: false, error });
    } else {
      try {
        const enlace = await this.consolidarEnSheets(archivosProcessados);
        this.logger.log(`✔ Consolidado: ${enlace}`);
        resultados.push({ tienda: 'Consolidado', ok: true, enlace });
      } catch (err) {
        this.logger.error(`✘ Consolidado: ${err.message}`);
        resultados.push({ tienda: 'Consolidado', ok: false, error: err.message });
      }
    }

    const duracion = `${((Date.now() - inicio) / 1000).toFixed(1)}s`;
    this.logger.log(`✅ Proceso completado en ${duracion}`);

    await this.mailService.sendDescargaPedidosReport({ date: new Date(), resultados, duracion });

    return { resultados, duracion };
  }

  // ─── Paso 1: panel web → botón Exportar → Buffer ──────────────────────────

  private async descargarPedidos(tienda: TiendaConfig): Promise<Buffer> {
    const MAX_EXPORT_ATTEMPTS = 3;
    const EXPORT_RETRY_DELAY  = 10_000; // 10 s entre reintentos

    const hoy = this.isoFecha(new Date());
    const startAt = this.configService.getOrThrow<string>('descargaPedidos.startAt');

    let downloadUrl = '';
    for (let attempt = 1; attempt <= MAX_EXPORT_ATTEMPTS; attempt++) {
      try {
        this.logger.log(`  · [${tienda.nombre}] Exportando ${startAt} → ${hoy} (intento ${attempt}/${MAX_EXPORT_ATTEMPTS})`);
        downloadUrl = await this.obtenerUrlExportacion(tienda, startAt, hoy);
        break;
      } catch (err: any) {
        this.logger.error(`  · [${tienda.nombre}] Exportación intento ${attempt} falló: ${err.message}`);
        if (attempt === MAX_EXPORT_ATTEMPTS) {
          throw new Error(`Exportación fallida tras ${MAX_EXPORT_ATTEMPTS} intentos (${tienda.nombre}): ${err.message}`);
        }
        await new Promise((r) => setTimeout(r, EXPORT_RETRY_DELAY));
      }
    }

    // ── Descarga con reintentos ───────────────────────────────────────────────
    const MAX_DOWNLOAD_ATTEMPTS = 3;
    const DOWNLOAD_TIMEOUT_MS   = 300_000; // 5 minutos por intento
    const DOWNLOAD_RETRY_DELAY  = 15_000;  // 15 s entre reintentos

    let lastDownloadError: Error | null = null;

    for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt++) {
      this.logger.log(`  · [${tienda.nombre}] Descargando archivo (intento ${attempt}/${MAX_DOWNLOAD_ATTEMPTS})...`);
      try {
        const fileRes = await firstValueFrom(
          this.httpService.get<ArrayBuffer>(downloadUrl, {
            responseType: 'arraybuffer',
            timeout: DOWNLOAD_TIMEOUT_MS,
          }),
        );
        const bytes = (fileRes.data as ArrayBuffer)?.byteLength ?? 0;
        this.logger.log(`  · [${tienda.nombre}] Archivo descargado: ${(bytes / 1024).toFixed(1)} KB`);
        return Buffer.from(fileRes.data);

      } catch (httpErr: any) {
        const status  = httpErr?.response?.status ?? 'sin respuesta';
        const code    = httpErr?.code ?? '';
        const message = httpErr?.message ?? '';
        const rawBody = httpErr?.response?.data;
        let body = '';
        if (rawBody instanceof ArrayBuffer) {
          body = Buffer.from(new Uint8Array(rawBody)).toString('utf8').slice(0, 500);
        } else if (Buffer.isBuffer(rawBody)) {
          body = (rawBody as Buffer).toString('utf8').slice(0, 500);
        } else if (typeof rawBody === 'string') {
          body = rawBody.slice(0, 500);
        } else if (rawBody) {
          body = JSON.stringify(rawBody).slice(0, 500);
        }

        this.logger.error(`  · [${tienda.nombre}] Error en intento ${attempt}: status=${status} code=${code} message=${message}`);
        if (body) this.logger.error(`    body: ${body}`);

        lastDownloadError = new Error(
          `Descarga del archivo falló (intento ${attempt}/${MAX_DOWNLOAD_ATTEMPTS}) — status=${status} code=${code} (${tienda.nombre})`,
        );

        if (attempt < MAX_DOWNLOAD_ATTEMPTS) {
          this.logger.log(`  · [${tienda.nombre}] Reintentando en ${DOWNLOAD_RETRY_DELAY / 1000}s...`);
          await new Promise((r) => setTimeout(r, DOWNLOAD_RETRY_DELAY));
        }
      }
    }

    throw lastDownloadError ?? new Error(`Descarga fallida tras ${MAX_DOWNLOAD_ATTEMPTS} intentos (${tienda.nombre})`);
  }

  private async obtenerUrlExportacion(tienda: TiendaConfig, desde: string, hasta: string): Promise<string> {
    const browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'win32' && { channel: 'chrome' }),
    });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      // El aviso de notificaciones (OneSignal) tapa los botones del panel
      await context.route(/onesignal/i, (route) => route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(60_000);

      await page.goto('https://app.venndelo.com/web/#/login', { waitUntil: 'load', timeout: 60_000 });
      await page.fill('input[placeholder="Correo Electrónico"]', tienda.webEmail);
      await page.fill('input[type="password"]', tienda.webPassword);
      await page.click('button.x-button-ingresar');
      await page.waitForFunction(() => !window.location.href.includes('/login'));
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
      this.logger.log(`  · [${tienda.nombre}] Sesión iniciada`);

      // La selección de tienda solo aparece en cuentas con acceso a varias
      const selector = page.getByRole('heading', { name: 'Selecciona tu tienda' });
      await selector.waitFor({ timeout: 10_000 }).catch(() => undefined);
      if (await selector.isVisible()) {
        const nombreBoton = new RegExp(`^${tienda.storeName.replace(/\./g, '\\.')}\\s`);
        await page.getByRole('button', { name: nombreBoton }).click();
        await page.waitForURL((url) => !url.pathname.includes('select-store'));
        await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
        this.logger.log(`  · [${tienda.nombre}] Tienda seleccionada: ${tienda.storeName}`);
      }

      await page.goto('https://app.venndelo.com/web/#/app/pedidos-l3', { waitUntil: 'load' });
      // El enlace de descarga no dice de qué tienda es: se comprueba la tienda activa antes de exportar
      const tiendaActiva = (await page.locator('.store-name-label').first().innerText()).trim();
      if (tiendaActiva !== tienda.storeName) {
        throw new Error(`Tienda activa "${tiendaActiva}", se esperaba "${tienda.storeName}"`);
      }

      await page.locator('a[ng-click^="togglePopExportar"]').click();
      await page.getByText('Exportar Pedidos', { exact: true }).click();

      const inputDesde = page.locator('input[placeholder="Desde"]');
      const inputHasta = page.locator('input[placeholder="Hasta"]');
      await inputDesde.click();
      await inputDesde.fill(desde);
      await inputHasta.click();
      await inputHasta.fill(hasta);
      await inputHasta.press('Enter');

      // La descarga se hace por fuera: se evita que el navegador baje el archivo dos veces
      await context.route(/\/v2\/api\/download\/order-export/, (route) => route.abort());

      // El enlace se toma de la respuesta del panel, sin depender de su formato
      const [response] = await Promise.all([
        context.waitForEvent('response', {
          predicate: (r) => r.url().includes('Admin_Order_Export.export') && r.request().method() === 'POST',
          timeout: 120_000,
        }),
        page.getByText('Exportar', { exact: true }).click(),
      ]);

      const enviado = response.request().postDataJSON()?.params;
      if (enviado?.start_at !== desde || enviado?.end_at !== hasta) {
        throw new Error(`El panel exportó ${enviado?.start_at} → ${enviado?.end_at}, se esperaba ${desde} → ${hasta}`);
      }

      const data = await response.json();
      const url: string | undefined = data?.result?.url;
      if (!url?.startsWith('https://app.venndelo.com/')) {
        throw new Error(data?.error?.message ?? `Venndelo no devolvió el enlace de descarga (HTTP ${response.status()})`);
      }
      this.logger.log(`  · [${tienda.nombre}] Export validado: tienda ${tiendaActiva}, ${desde} → ${hasta}`);
      return url;
    } finally {
      await browser.close();
    }
  }

  // ─── Paso 2: procesar Excel en memoria ───────────────────────────────────

  private async procesarExcel(
    buffer: Buffer,
    tienda: TiendaConfig,
  ): Promise<{ buffer: Buffer; nombre: string }> {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer);

    const hojaItems = workbook.getWorksheet(EXCEL.hojaItems);
    if (!hojaItems) throw new Error(`Hoja "${EXCEL.hojaItems}" no encontrada (${tienda.nombre})`);

    const totalPorPin = new Map<string, number>();
    hojaItems.eachRow((row, rowNum) => {
      if (rowNum === 1) return;
      const pin = String(row.getCell(EXCEL.colPinItems).value ?? '').trim();
      const cant = Number(row.getCell(EXCEL.colUnidades).value) || 0;
      if (pin) totalPorPin.set(pin, (totalPorPin.get(pin) ?? 0) + cant);
    });
    this.logger.log(`  · ${tienda.nombre}: ${totalPorPin.size} PINs únicos`);

    const hojaDetalle = workbook.getWorksheet(EXCEL.hojaDetalle);
    if (!hojaDetalle) throw new Error(`Hoja "${EXCEL.hojaDetalle}" no encontrada (${tienda.nombre})`);

    let actualizadas = 0;
    hojaDetalle.eachRow((row, rowNum) => {
      if (rowNum === 1) return;
      const pin = String(row.getCell(EXCEL.colPinDetalle).value ?? '').trim();
      if (pin && totalPorPin.has(pin)) {
        row.getCell(EXCEL.colTotalItems).value = totalPorPin.get(pin);
        row.commit();
        actualizadas++;
      }
    });
    this.logger.log(`  · ${tienda.nombre}: ${actualizadas} filas actualizadas`);

    const hoy = this.isoFecha(new Date());
    const nombre = `pedidos_${tienda.nombre}_procesado_${hoy}.xlsx`;
    const processedBuffer = await workbook.xlsx.writeBuffer();
    return { buffer: Buffer.from(processedBuffer), nombre };
  }

  // ─── Paso 3: subir xlsx a Google Drive ───────────────────────────────────

  private async subirADrive(buffer: Buffer, nombre: string, folderId: string): Promise<string> {
    const response = await this.drive.files.create({
      requestBody: {
        name: nombre,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ...(folderId && { parents: [folderId] }),
      },
      media: {
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        body: Readable.from(buffer),
      },
      fields: 'id, name, webViewLink',
      supportsAllDrives: true,
    });
    return response.data.webViewLink ?? '';
  }

  // ─── Paso 4: consolidar en Google Sheets ─────────────────────────────────

  private async consolidarEnSheets(archivos: ArchivoProcessado[]): Promise<string> {
    const fileId = this.configService.getOrThrow<string>('descargaPedidos.consolidadoFileId');

    const meta = await this.sheets.spreadsheets.get({
      spreadsheetId: fileId,
      fields: 'sheets.properties.title',
    });
    const hojaNombre = (meta.data.sheets ?? [])[0]?.properties?.title ?? 'Hoja 1';

    const todasLasFilas: (string | number)[][] = [];
    for (let i = 0; i < archivos.length; i++) {
      const filas = await this.leerDetalleComoArray(archivos[i].buffer);
      const data = i > 0 ? filas.slice(1) : filas;
      todasLasFilas.push(...data);
      this.logger.log(`  · ${archivos[i].tienda}: ${data.length} filas`);
    }

    await this.sheets.spreadsheets.values.clear({
      spreadsheetId: fileId,
      range: hojaNombre,
    });

    await this.sheets.spreadsheets.values.update({
      spreadsheetId: fileId,
      range: `${hojaNombre}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: todasLasFilas as string[][] },
    });

    this.logger.log(`  · Total filas escritas: ${todasLasFilas.length}`);
    return `https://docs.google.com/spreadsheets/d/${fileId}/edit`;
  }

  private async leerDetalleComoArray(buffer: Buffer): Promise<(string | number)[][]> {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer);

    const hoja = workbook.getWorksheet(EXCEL.hojaDetalle);
    if (!hoja) throw new Error(`Hoja "${EXCEL.hojaDetalle}" no encontrada en el buffer`);

    const filas: (string | number)[][] = [];
    hoja.eachRow(row => {
      const valores: (string | number)[] = [];
      row.eachCell({ includeEmpty: true }, cell => {
        if (cell.value instanceof Date) {
          valores.push(cell.value.toISOString().split('T')[0]);
        } else if (cell.value && typeof cell.value === 'object' && 'result' in cell.value) {
          valores.push((cell.value as ExcelJS.CellFormulaValue).result as string | number ?? '');
        } else {
          valores.push((cell.value as string | number) ?? '');
        }
      });
      filas.push(valores);
    });
    return filas;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private getTiendas(): TiendaConfig[] {
    return [
      {
        nombre: 'Cali',
        webEmail: this.configService.getOrThrow('descargaPedidos.cali.webEmail'),
        webPassword: this.configService.getOrThrow('descargaPedidos.cali.webPassword'),
        driveFolderId: this.configService.get('descargaPedidos.cali.driveFolderId', ''),
        storeName: 'Partner Shop',
      },
      {
        nombre: 'Bogotá',
        webEmail: this.configService.getOrThrow('descargaPedidos.bogota.webEmail'),
        webPassword: this.configService.getOrThrow('descargaPedidos.bogota.webPassword'),
        driveFolderId: this.configService.get('descargaPedidos.bogota.driveFolderId', ''),
        storeName: 'Partnsershop2.0',
      },
    ];
  }

  private buildGoogleAuth(scopes: string[]) {
    const oauthClientId = this.configService.get<string>('google.oauthClientId');
    const oauthClientSecret = this.configService.get<string>('google.oauthClientSecret');
    const oauthRefreshToken = this.configService.get<string>('google.oauthRefreshToken');

    if (oauthClientId && oauthClientSecret && oauthRefreshToken) {
      const oauth2Client = new google.auth.OAuth2(oauthClientId, oauthClientSecret);
      oauth2Client.setCredentials({ refresh_token: oauthRefreshToken });
      return oauth2Client;
    }

    return new google.auth.GoogleAuth({
      credentials: {
        client_email: this.configService.get<string>('google.clientEmail'),
        private_key: (this.configService.get<string>('google.privateKey') ?? '').replace(/\\n/g, '\n'),
      },
      scopes,
    });
  }

  private isoFecha(date: Date): string {
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0'),
    ].join('-');
  }
}
