import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Jenis pertanyaan formulir dinamis yang didukung renderer publik. */
export const FORM_QUESTION_TYPES = [
  'TEXT',
  'TEXTAREA',
  'DATE',
  'PHONE',
  'NUMBER',
  'SELECT',
  'RADIO',
  'CHECKBOX',
  'FILE',
] as const;
export type FormQuestionType = (typeof FORM_QUESTION_TYPES)[number];

export class CreateFormQuestionDto {
  @IsString()
  @MaxLength(200)
  label!: string;

  @IsIn(FORM_QUESTION_TYPES)
  type!: FormQuestionType;

  /** Pilihan jawaban — wajib untuk SELECT/RADIO/CHECKBOX. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  options?: string[];

  @IsOptional()
  @IsBoolean()
  required?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  helpText?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateFormQuestionDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  label?: string;

  @IsOptional()
  @IsIn(FORM_QUESTION_TYPES)
  type?: FormQuestionType;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  options?: string[];

  @IsOptional()
  @IsBoolean()
  required?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  helpText?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

/** Satu jawaban dari pengisi formulir publik. */
export class PublicAnswerDto {
  @IsUUID()
  questionId!: string;

  /** Teks jawaban; CHECKBOX = array string (divalidasi di service);
   * FILE = URL hasil upload /public/registration-form/upload. */
  @IsString()
  @MaxLength(5000)
  value!: string;
}

export class SubmitPublicFormDto {
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PublicAnswerDto)
  answers!: PublicAnswerDto[];

  /** Token anti-bot dari GET /public/registration-form/token. */
  @IsString()
  token!: string;

  /** Program yang diklik pengisi di /program — konteks minat, bukan jawaban. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  programInterest?: string;

  /** Honeypot — harus kosong; hanya bot yang mengisi. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  website?: string;
}

export class ReviewFormSubmissionDto {
  @IsIn(['NEW', 'CONTACTED', 'VERIFIED', 'REJECTED'])
  status!: 'NEW' | 'CONTACTED' | 'VERIFIED' | 'REJECTED';

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reviewerNotes?: string;
}
