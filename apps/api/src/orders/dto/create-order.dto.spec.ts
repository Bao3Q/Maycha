import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateOrderDto } from './create-order.dto';

describe('CreateOrderDto', () => {
  const errorsOf = async (body: unknown) =>
    validate(plainToInstance(CreateOrderDto, body), { whitelist: true });

  it('chỉ cần productId, size, qty: server tự tra tên và giá', async () => {
    expect(await errorsOf({ items: [{ productId: '1', size: 'S', qty: 1 }] })).toHaveLength(0);
  });

  it('vẫn chặn dữ liệu sai: qty 0, size lạ, giá âm', async () => {
    const errors = await errorsOf({
      items: [{ productId: '1', size: 'XL', qty: 0, unitPrice: -1 }],
    });
    const messages = JSON.stringify(errors);
    expect(messages).toContain('qty');
    expect(messages).toContain('size');
    expect(messages).toContain('unitPrice');
  });
});
