import {
  ValidateIf,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export class UpdateStudentDto {
  @IsOptional()
  @IsString()
  @MinLength(3, { message: 'Nama minimal 3 karakter.' })
  @MaxLength(100)
  name?: string;

  @ValidateIf((o) => !!o.email)
  @IsEmail({}, { message: 'Email tidak valid.' })
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsDateString({}, { message: 'Tanggal lahir tidak valid.' })
  dateOfBirth?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  address?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  schoolOrigin?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  schoolGrade?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  schoolLevel?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  nis?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  majorChoice1?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  majorChoice2?: string | null;

  @IsOptional()
  @IsIn(['M', 'F', 'OTHER'], { message: 'Gender tidak valid.' })
  gender?: 'M' | 'F' | 'OTHER' | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  /** Status asal daftar: true = daftar mandiri/orang luar, false = siswa resmi GFS. */
  @IsOptional()
  @IsBoolean()
  isExternal?: boolean;
}
