import {
  ArrayMaxSize,
  IsArray,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class SaveExamAnswerDto {
  @IsArray()
  @IsString({ each: true })
  selectedOptionIds?: string[];

  @IsOptional()
  @IsString()
  textAnswer?: string;
}

export class SubmitExamDto {
  // Empty for now - submit is just a status change
}

/** Satu baris input nilai manual (ujian kertas) untuk satu siswa. */
export class ManualScoreEntryDto {
  @IsUUID('4', { message: 'studentId tidak valid.' })
  studentId: string;

  /**
   * Peta skor per kolom — kunci: subtesId / subjectId / 'TOTAL' mengikuti
   * kolom rekap ujian; nilai: poin integer dalam skala poin ujian (0..maks
   * kolom). Kolom yang tidak diisi dianggap belum dinilai.
   */
  @IsObject({ message: 'scores harus objek kunci→angka.' })
  scores: Record<string, number>;

  /** Catatan penilaian per siswa (mis. "remedial", "tidak masuk hari H"). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class SaveManualScoresDto {
  @IsArray({ message: 'entries harus array.' })
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ManualScoreEntryDto)
  entries: ManualScoreEntryDto[];
}
