import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { SettingsModule } from '../settings/settings.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import {
  FormBuilderController,
  PublicFormController,
} from './form-builder.controller';
import { FormBuilderService } from './form-builder.service';

@Module({
  imports: [MediaModule, SettingsModule, WhatsAppModule],
  controllers: [FormBuilderController, PublicFormController],
  providers: [FormBuilderService],
})
export class FormBuilderModule {}
