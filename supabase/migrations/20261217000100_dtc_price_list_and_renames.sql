-- =====================================================================
-- 2026-12-17: the client's direct-to-customer price list, the client's new product names, and cookie ingredients.
--
--  1. Renames (client call 2026-12-17). Product and pack names change; SKU codes, barcodes and prices stay.
--  2. New D2C prices (La Mia Torte muesli, millet & protein mixes, veggie crisps). Both MRP and the
--     website price move to the list price, because the website must never charge more than MRP.
--     Prices are dated from today: history is kept, never rewritten (same as set_price()).
--     Distributor prices are not touched. Products not on the list keep their prices.
--  3. New packs: 200 g pouches for the eight products that have them on the list. The Fruit & Nut PET jar is now 150 g (was 140 g; no stock).
--  4. New products: Protein Healthy Mix, Desi Masala Edamame, Salted Veggie Crisps, Peri Peri Makhana.
--     GST, HSN and shelf life copied from the closest existing product (indicative, CA to confirm).
--  5. Cookie ingredients as the client listed them. Label information stays unconfirmed: the list
--     must be put in descending order of weight, with allergens, before a manager confirms it.
-- =====================================================================

-- ---------------------------------------------------------------- 1. renames
with r(old_name, new_name) as (values
  ('Instant Multigrain Dosa Mix',   'HP Multigrain Instant Dosa Mix'),
  ('Instant MultiMillet Dosa Mix',  'HP MultiMillet Instant Dosa Mix'),
  ('Instant Pesarattu Dosa Mix',    'HP Instant Pesarattu Dosa Mix'),
  ('Instant Peanut Putana Chutney', 'Signature Instant Peanut Putana Chutney'),
  ('Ragi Flour',                    'Ragi Flour (Finger Millet)'),
  ('Jowar Flour',                   'White Jowar Flour (Sorghum)'),
  ('Bajra Flour',                   'Bajra Flour (Pearl Millet)'),
  ('Sattu (Roasted Gram Flour)',    'Whole-Chilka Sattu (Roasted Gram Flour)'),
  ('Peri Peri Vegie Chips',         'Peri Peri Veggie Chips')
), packs as (
  update skus s set name = r.new_name || substr(s.name, length(r.old_name) + 1)
    from products p, r
   where p.id = s.product_id and p.name = r.old_name and p.item_type = 'finished'
     and left(s.name, length(r.old_name)) = r.old_name
  returning s.id
)
update products p set name = r.new_name
  from r where p.name = r.old_name and p.item_type = 'finished';

-- ---------------------------------------------------------------- helpers (session-only, pg_temp)
create function pg_temp.dated_price(p_sku uuid, p_list text, p_price numeric) returns void
language plpgsql as $$
declare v_list uuid := (select id from price_lists where code = p_list); v_from date := today_ist();
begin
  update price_list_items set effective_to = v_from - 1
   where price_list_id = v_list and sku_id = p_sku and effective_from < v_from
     and (effective_to is null or effective_to >= v_from);
  insert into price_list_items (price_list_id, sku_id, price, effective_from)
  values (v_list, p_sku, p_price, v_from)
  on conflict (price_list_id, sku_id, effective_from) do update set price = excluded.price;
end $$;

-- MRP and website price for one pack
create function pg_temp.d2c_price(p_sku uuid, p_price numeric) returns void
language plpgsql as $$
begin
  update skus set mrp = p_price where id = p_sku;
  perform pg_temp.dated_price(p_sku, 'MRP', p_price);
  perform pg_temp.dated_price(p_sku, 'WEB', p_price);
end $$;

-- Find or create a pack of a product, named "<product> <size> g <Pouch|Pet Jar>", then price it
create function pg_temp.d2c_pack(p_product text, p_grams numeric, p_kind text, p_price numeric) returns void
language plpgsql as $$
declare v_prod uuid; v_sku uuid;
begin
  select id into v_prod from products where name = p_product and item_type = 'finished';
  if v_prod is null then return; end if;  -- not in this database (demo / tests): nothing to price
  select id into v_sku from skus
   where product_id = v_prod and not is_sample and pack_size = p_grams and pack_unit = 'g'
     and name ilike '%' || p_kind;
  if v_sku is null then
    insert into skus (product_id, name, pack_size, pack_unit, mrp, reorder_level, weight_grams)
    values (v_prod, p_product || ' ' || trim(to_char(p_grams, 'FM99990')) || ' g ' || p_kind, p_grams, 'g', p_price, 0, p_grams)
    returning id into v_sku;
  end if;
  perform pg_temp.d2c_price(v_sku, p_price);
end $$;

-- ---------------------------------------------------------------- 3. Fruit & Nut jar is 150 g
update skus set pack_size = 150, weight_grams = 150, name = 'Fruit & Nut Muesli 150 g Pet Jar'
 where code = 'MT-000002' and name = 'Fruit & Nut Muesli 140 g Pet Jar';

-- ---------------------------------------------------------------- 4. new products
insert into products (brand_id, category_id, name, tax_rate_id, shelf_life_days, is_batch_tracked, item_type)
select ref.brand_id, ref.category_id, n.name, ref.tax_rate_id, ref.shelf_life_days, ref.is_batch_tracked, 'finished'
  from (values
    ('Protein Healthy Mix',  'Masala Protein Bean Mix'),
    ('Desi Masala Edamame',  'Masala Protein Bean Mix'),
    ('Salted Veggie Crisps', 'Peri Peri Veggie Chips'),
    ('Peri Peri Makhana',    'Peri Peri Veggie Chips')
  ) n(name, like_name)
  join products ref on ref.name = n.like_name and ref.item_type = 'finished'
 where not exists (select 1 from products x where x.name = n.name);

-- ---------------------------------------------------------------- 2. the price list
select pg_temp.d2c_pack(v.product, v.grams, v.kind, v.price)
  from (values
    -- Muesli
    ('Fruit & Nut Muesli', 150, 'Pouch', 249), ('Fruit & Nut Muesli', 200, 'Pouch', 319),
    ('Fruit & Nut Muesli', 250, 'Pouch', 369), ('Fruit & Nut Muesli', 500, 'Pouch', 699),
    ('Fruit & Nut Muesli', 150, 'Pet Jar', 279),
    ('Nutty Mango Millets & Nuts Muesli', 150, 'Pouch', 269), ('Nutty Mango Millets & Nuts Muesli', 200, 'Pouch', 339),
    ('Nutty Mango Millets & Nuts Muesli', 250, 'Pouch', 399), ('Nutty Mango Millets & Nuts Muesli', 500, 'Pouch', 759),
    ('Nutty Mango Millets & Nuts Muesli', 120, 'Pet Jar', 259),
    ('Nutty Orange Millets & Nuts Muesli', 150, 'Pouch', 269), ('Nutty Orange Millets & Nuts Muesli', 200, 'Pouch', 339),
    ('Nutty Orange Millets & Nuts Muesli', 250, 'Pouch', 399), ('Nutty Orange Millets & Nuts Muesli', 500, 'Pouch', 759),
    ('Nutty Orange Millets & Nuts Muesli', 120, 'Pet Jar', 259),
    ('Crunchy Strawberry Millets & Nuts Muesli', 150, 'Pouch', 269), ('Crunchy Strawberry Millets & Nuts Muesli', 200, 'Pouch', 339),
    ('Crunchy Strawberry Millets & Nuts Muesli', 250, 'Pouch', 399), ('Crunchy Strawberry Millets & Nuts Muesli', 500, 'Pouch', 759),
    ('Crunchy Strawberry Millets & Nuts Muesli', 120, 'Pet Jar', 259),
    -- Millet & protein mixes
    ('Pudina Millet Crunch', 150, 'Pouch', 299), ('Pudina Millet Crunch', 200, 'Pouch', 379),
    ('Pudina Millet Crunch', 250, 'Pouch', 449), ('Pudina Millet Crunch', 500, 'Pouch', 849),
    ('Pudina Millet Crunch', 100, 'Pet Jar', 239),
    ('Protein Healthy Mix', 150, 'Pouch', 279), ('Protein Healthy Mix', 200, 'Pouch', 349),
    ('Protein Healthy Mix', 250, 'Pouch', 419), ('Protein Healthy Mix', 500, 'Pouch', 789),
    ('Protein Healthy Mix', 170, 'Pet Jar', 349),
    ('Peri Peri Trail Mix', 150, 'Pouch', 289), ('Peri Peri Trail Mix', 200, 'Pouch', 369),
    ('Peri Peri Trail Mix', 250, 'Pouch', 429), ('Peri Peri Trail Mix', 500, 'Pouch', 819),
    ('Peri Peri Trail Mix', 175, 'Pet Jar', 369),
    ('Masala Protein Bean Mix', 150, 'Pouch', 299), ('Masala Protein Bean Mix', 200, 'Pouch', 379),
    ('Masala Protein Bean Mix', 250, 'Pouch', 449), ('Masala Protein Bean Mix', 500, 'Pouch', 849),
    ('Masala Protein Bean Mix', 120, 'Pet Jar', 269),
    ('Desi Masala Edamame', 150, 'Pouch', 269), ('Desi Masala Edamame', 200, 'Pouch', 339),
    ('Desi Masala Edamame', 250, 'Pouch', 399), ('Desi Masala Edamame', 500, 'Pouch', 759),
    ('Desi Masala Edamame', 120, 'Pet Jar', 249),
    -- Veggie crisps & makhana
    ('Peri Peri Veggie Chips', 90, 'Pouch', 219), ('Peri Peri Veggie Chips', 200, 'Pouch', 449),
    ('Peri Peri Veggie Chips', 250, 'Pouch', 549), ('Peri Peri Veggie Chips', 500, 'Pouch', 1049),
    ('Salted Veggie Crisps', 150, 'Pouch', 319), ('Salted Veggie Crisps', 200, 'Pouch', 419),
    ('Salted Veggie Crisps', 250, 'Pouch', 519), ('Salted Veggie Crisps', 500, 'Pouch', 999),
    ('Peri Peri Makhana', 30, 'Pouch', 139)
  ) v(product, grams, kind, price);

-- ---------------------------------------------------------------- 5. cookie ingredients (client's list, not yet in weight order)
update products p set ingredients = i.list
  from (values
    ('Classic Chocolate Chip', 'Unsalted butter, cream cheese, brown sugar, white caster sugar, vanilla essence, milk, all-purpose flour, cocoa powder (dark), cocoa powder (medium), corn flour, baking soda, baking powder, salt, dark compound chocolate, milk compound chocolate, white compound chocolate, Nutella'),
    ('Red Velvet Melt', 'Unsalted butter, cream cheese, brown sugar, white caster sugar, vanilla essence, apple cider vinegar, milk, cocoa powder (medium), baking soda, baking powder, salt, white chocolate'),
    ('Jowar Jeera Delight (8 nos.)', 'Unsalted butter, sugar, jowar flour, roasted jeera, salt, baking powder, milk'),
    ('Mocha Me Happy', 'Unsalted butter, cream cheese, brown sugar, white caster sugar, instant coffee, all-purpose flour, baking soda, baking powder, salt, chopped walnuts, cocoa powder (dark), cocoa powder (medium), dark compound chocolate, milk compound chocolate'),
    ('Biscoff Indulgence', 'Unsalted butter, cream cheese, brown sugar, white caster sugar, Biscoff spread, all-purpose flour, baking soda, baking powder, salt, dark compound chocolate, milk compound chocolate, milk'),
    ('Carrot Crème Melt', 'Unsalted butter, cream cheese, brown sugar, white powdered sugar, vanilla essence, milk, all-purpose flour, corn flour, baking soda, baking powder, salt, fresh grated carrots, ground cinnamon, nutmeg, chopped walnuts')
  ) i(name, list)
 where p.name = i.name and p.item_type = 'finished' and p.ingredients is null;
