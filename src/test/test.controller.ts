import { Controller, Post, Get, Body } from '@nestjs/common';
import { whatsappService } from '../notifications/whatsapp.service';
import { Admin } from '../auth/admin.decorator';

@Admin()
@Controller('test')
export class TestController {
  @Post('whatsapp')
  async testWhatsapp(@Body() body: { phone: string; message: string }) {
    console.log(`📱 Enviando mensaje a ${body.phone}...`);
    const result = await whatsappService.sendMessage(body.phone, body.message);
    return { success: result, phone: body.phone };
  }

  /** Estado de la conexión y, si está esperando vincular, el texto del QR. */
  @Get('whatsapp/estado')
  getWhatsappStatus() {
    return whatsappService.getStatus();
  }

  /**
   * Reinicia WhatsApp. Con `{ "borrar_sesion": true }` borra la sesión guardada
   * para forzar un QR nuevo (desvincula el dispositivo del servidor).
   */
  @Post('whatsapp/reiniciar')
  async restartWhatsapp(@Body() body: { borrar_sesion?: boolean }) {
    return whatsappService.restart(body?.borrar_sesion === true);
  }

  @Get('grupos')
  async getGroups() {
    const groups = await whatsappService.getGroups();
    return { groups };
  }

  @Post('grupo')
  async testGrupo(@Body() body: { message: string }) {
    const result = await whatsappService.sendGroupMessage(
      process.env.WHATSAPP_GROUP_ID,
      body.message,
    );
    return {
      success: result,
      groupId: process.env.WHATSAPP_GROUP_ID,
      whatsappReady: whatsappService.isReady(),
    };
  }
}
