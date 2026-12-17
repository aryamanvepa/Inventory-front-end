-- 2026-12-17: the client's "Pistachio Creme Melt" is our Berry Nutty About Pista (confirmed by the owner).
-- Ingredients as the client listed them (not yet in weight order, so the label information stays unconfirmed).
update products set ingredients = 'Unsalted butter, cream cheese, brown sugar, white caster sugar, vanilla essence, milk, all-purpose flour, corn flour, baking soda, baking powder, salt, dark compound chocolate, pistachio paste, pistachios'
 where name = 'Berry Nutty About Pista' and item_type = 'finished' and ingredients is null;
