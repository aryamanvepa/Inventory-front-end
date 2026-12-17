-- =====================================================================
-- 2026-12-17: new La Mia Torte cookie, Oreo Cookies n Cream (the client's name; the shop has its content and photo
-- ready under this exact name). Same as Biscoff Indulgence: 70 g, MRP ₹200, website ₹190, same category, GST and
-- shelf life. Like every cookie it gets a free 25 g sample pack. Ingredients as the client listed them (not yet
-- in weight order, so the label information stays unconfirmed).
-- =====================================================================

insert into products (brand_id, category_id, name, tax_rate_id, shelf_life_days, is_batch_tracked, item_type, ingredients)
select ref.brand_id, ref.category_id, 'Oreo Cookies n Cream', ref.tax_rate_id, ref.shelf_life_days, ref.is_batch_tracked, 'finished',
       'Unsalted butter, cream cheese, brown sugar, white caster sugar, vanilla essence, milk, all-purpose flour, corn flour, baking soda, baking powder, salt, dark compound chocolate, white compound chocolate, Oreo biscuits'
  from products ref
 where ref.name = 'Biscoff Indulgence' and ref.item_type = 'finished'
   and not exists (select 1 from products x where x.name = 'Oreo Cookies n Cream');

insert into skus (product_id, name, pack_size, pack_unit, mrp, reorder_level, weight_grams)
select p.id, 'Oreo Cookies n Cream 70 g', 70, 'g', 200, 0, 70
  from products p
 where p.name = 'Oreo Cookies n Cream'
   and not exists (select 1 from skus s where s.product_id = p.id and not s.is_sample and s.pack_size = 70);

insert into price_list_items (price_list_id, sku_id, price, effective_from)
select pl.id, s.id, v.price, today_ist()
  from (values ('MRP', 200), ('WEB', 190)) v(list, price)
  join price_lists pl on pl.code = v.list
  join skus s on s.name = 'Oreo Cookies n Cream 70 g'
 where not exists (select 1 from price_list_items x where x.price_list_id = pl.id and x.sku_id = s.id);

insert into skus (product_id, name, pack_size, pack_unit, mrp, reorder_level, weight_grams, is_sample)
select p.id, 'Oreo Cookies n Cream 25 g Sample', 25, 'g', null, 0, 25, true
  from products p
 where p.name = 'Oreo Cookies n Cream'
   and not exists (select 1 from skus s where s.product_id = p.id and s.is_sample and s.pack_size = 25);
