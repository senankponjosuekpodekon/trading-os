import { IsNumber, IsPositive } from 'class-validator';

export class ClosePositionDto {
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  exitPrice!: number;
}
