import { NotFoundException } from '@nestjs/common';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

describe('ProductsController', () => {
  let controller: ProductsController;

  beforeEach(() => {
    controller = new ProductsController(new ProductsService());
  });

  it('GET /products/:id trả về sản phẩm khi tồn tại', async () => {
    const product = await controller.findOne('1');
    expect(product.id).toBe('1');
  });

  it('GET /products/:id ném 404 khi sản phẩm không tồn tại', async () => {
    await expect(controller.findOne('khong-ton-tai')).rejects.toThrow(NotFoundException);
  });
});
