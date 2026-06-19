import { Database } from "bun:sqlite";
import { join } from "path";

// Initialize SQLite database
const db = new Database("pos.db");

// Enable foreign keys
db.run("PRAGMA foreign_keys = ON;");

// Initialize tables
db.run(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    stock INTEGER NOT NULL DEFAULT 0,
    barcode TEXT UNIQUE
  );
`);

db.run(`
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    total_amount REAL NOT NULL
  );
`);

db.run(`
  CREATE TABLE IF NOT EXISTS transaction_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id INTEGER,
    product_id INTEGER,
    quantity INTEGER NOT NULL,
    price REAL NOT NULL,
    FOREIGN KEY(transaction_id) REFERENCES transactions(id),
    FOREIGN KEY(product_id) REFERENCES products(id)
  );
`);

// Seed database with mock products if empty
const countQuery = db.query("SELECT COUNT(*) as count FROM products");
const result = countQuery.get() as { count: number };
if (result.count === 0) {
  const insertProduct = db.prepare(`
    INSERT INTO products (name, price, stock, barcode) VALUES ($name, $price, $stock, $barcode)
  `);
  
  const seedProducts = [
    { name: "Espresso", price: 2.50, stock: 100, barcode: "8801" },
    { name: "Cappuccino", price: 3.50, stock: 80, barcode: "8802" },
    { name: "Caffe Latte", price: 3.75, stock: 90, barcode: "8803" },
    { name: "Butter Croissant", price: 2.25, stock: 35, barcode: "8804" },
    { name: "Chocolate Muffin", price: 2.75, stock: 40, barcode: "8805" },
    { name: "Tuna Sandwich", price: 4.95, stock: 20, barcode: "8806" },
    { name: "Iced Green Tea", price: 3.00, stock: 75, barcode: "8807" },
    { name: "Mineral Water", price: 1.25, stock: 200, barcode: "8808" }
  ];

  db.transaction(() => {
    for (const prod of seedProducts) {
      insertProduct.run({
        $name: prod.name,
        $price: prod.price,
        $stock: prod.stock,
        $barcode: prod.barcode
      });
    }
  })();
  console.log("Database seeded successfully.");
}

// Serve standard routes
const PORT = 3000;
console.log(`Server starting on http://localhost:${PORT}`);

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    // Static front-end file delivery
    if (path === "/" || path === "/index.html") {
      const filePath = join(import.meta.dir, "public", "index.html");
      const file = Bun.file(filePath);
      if (await file.exists()) {
        return new Response(file);
      } else {
        return new Response("Frontend index.html not found.", { status: 404 });
      }
    }

    // API: GET Products
    if (path === "/api/products" && method === "GET") {
      try {
        const query = db.query("SELECT * FROM products ORDER BY name ASC");
        const products = query.all();
        return Response.json(products);
      } catch (err: any) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // API: POST Product (Add/Update)
    if (path === "/api/products" && method === "POST") {
      try {
        const body = await req.json();
        const { id, name, price, stock, barcode } = body;

        if (!name || price == null || stock == null) {
          return Response.json({ error: "Missing required fields (name, price, stock)" }, { status: 400 });
        }

        if (id) {
          // Update
          const stmt = db.prepare(`
            UPDATE products 
            SET name = $name, price = $price, stock = $stock, barcode = $barcode 
            WHERE id = $id
          `);
          stmt.run({ $id: id, $name: name, $price: price, $stock: stock, $barcode: barcode || null });
          return Response.json({ success: true, message: "Product updated successfully." });
        } else {
          // Insert
          const stmt = db.prepare(`
            INSERT INTO products (name, price, stock, barcode) 
            VALUES ($name, $price, $stock, $barcode)
          `);
          stmt.run({ $name: name, $price: price, $stock: stock, $barcode: barcode || null });
          return Response.json({ success: true, message: "Product created successfully." });
        }
      } catch (err: any) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // API: DELETE Product
    if (path.startsWith("/api/products/") && method === "DELETE") {
      try {
        const parts = path.split("/");
        const id = parseInt(parts[parts.length - 1], 10);
        if (isNaN(id)) {
          return Response.json({ error: "Invalid product ID" }, { status: 400 });
        }

        const stmt = db.prepare("DELETE FROM products WHERE id = $id");
        stmt.run({ $id: id });
        return Response.json({ success: true, message: "Product deleted successfully." });
      } catch (err: any) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // API: POST Checkout (Transaction)
    if (path === "/api/checkout" && method === "POST") {
      try {
        const body = await req.json();
        const { items } = body; // Array of { id, quantity, price }

        if (!items || !Array.isArray(items) || items.length === 0) {
          return Response.json({ error: "No items in checkout request" }, { status: 400 });
        }

        // Run entire checkout in a single SQLite transaction
        let transactionId: number | null = null;
        let totalAmount = 0;

        db.transaction(() => {
          // Calculate total and verify stock
          for (const item of items) {
            const prod = db.query("SELECT price, stock FROM products WHERE id = ?").get(item.id) as { price: number, stock: number } | null;
            if (!prod) {
              throw new Error(`Product ID ${item.id} not found.`);
            }
            if (prod.stock < item.quantity) {
              throw new Error(`Insufficient stock for product ID ${item.id}. Available: ${prod.stock}, Requested: ${item.quantity}`);
            }
            totalAmount += item.price * item.quantity;
          }

          // Insert Transaction
          const txStmt = db.prepare("INSERT INTO transactions (total_amount) VALUES ($total_amount) RETURNING id");
          const txRes = txStmt.get({ $total_amount: totalAmount }) as { id: number };
          transactionId = txRes.id;

          // Process each item
          const itemStmt = db.prepare(`
            INSERT INTO transaction_items (transaction_id, product_id, quantity, price)
            VALUES ($transaction_id, $product_id, $quantity, $price)
          `);
          const updateStockStmt = db.prepare(`
            UPDATE products SET stock = stock - $quantity WHERE id = $id
          `);

          for (const item of items) {
            // Record item
            itemStmt.run({
              $transaction_id: transactionId,
              $product_id: item.id,
              $quantity: item.quantity,
              $price: item.price
            });

            // Update product stock
            updateStockStmt.run({
              $quantity: item.quantity,
              $id: item.id
            });
          }
        })();

        return Response.json({ success: true, transactionId, totalAmount });
      } catch (err: any) {
        return Response.json({ error: err.message }, { status: 400 });
      }
    }

    // API: GET Transactions
    if (path === "/api/transactions" && method === "GET") {
      try {
        // Query to get transactions with their items aggregated or structured
        const txsQuery = db.query("SELECT * FROM transactions ORDER BY timestamp DESC LIMIT 100");
        const txs = txsQuery.all() as any[];

        const itemsQuery = db.prepare(`
          SELECT ti.id, ti.quantity, ti.price, p.name 
          FROM transaction_items ti
          LEFT JOIN products p ON ti.product_id = p.id
          WHERE ti.transaction_id = $txId
        `);

        // Populate items for each transaction
        const transactions = txs.map((tx) => {
          const items = itemsQuery.all({ $txId: tx.id });
          return {
            ...tx,
            items
          };
        });

        return Response.json(transactions);
      } catch (err: any) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    return new Response("Not Found", { status: 404 });
  }
});