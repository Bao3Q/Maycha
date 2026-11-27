-- Seed the default catalog when Prisma builds a fresh database.
INSERT INTO "Product" ("id", "name", "price", "imageUrl", "stock")
VALUES
  ('1', 'Hồng Trà Bí Đao', 35000, 'https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcSfPmaUq0ZUeh60MyAzdACJq5NI9F-9tj4X2Qdkk9zRQQ&s=10', 50),
  ('2', 'Trà Đào Cam Sả', 39000, 'https://cdn.tgdd.vn/2020/07/CookRecipe/GalleryStep/thanh-pham-273.jpg', 40),
  ('3', 'Cà Phê Sữa Pha Máy', 30000, 'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?w=500', 30),
  ('4', 'Cappuccino', 45000, 'https://images.unsplash.com/photo-1534778101976-62847782c213?w=500', 25)
ON CONFLICT ("id") DO NOTHING;
