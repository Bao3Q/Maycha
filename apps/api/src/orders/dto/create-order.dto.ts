import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

export enum OrderSize {
  S = 'S',
  M = 'M',
  L = 'L',
}

export class CreateOrderItemDto {
  @IsString()
  @IsNotEmpty()
  productId: string;

  // Chỉ để tương thích client cũ: server luôn tự tra tên và giá theo productId.
  @IsString()
  @IsOptional()
  productName?: string;

  @IsEnum(OrderSize)
  @IsNotEmpty()
  size: OrderSize;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  toppings?: string[];

  @IsInt()
  @Min(1)
  qty: number;

  @IsInt()
  @Min(0)
  @IsOptional()
  unitPrice?: number;
}

export class CreateOrderDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateOrderItemDto)
  items: CreateOrderItemDto[];

  @IsString()
  @IsOptional()
  voucherCode?: string;
}