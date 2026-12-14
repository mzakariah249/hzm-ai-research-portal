// Vercel imports this Express app as a serverless function.
const app = require('./src/server');

// Start a normal HTTP listener only when running locally with `npm start`.
if (require.main === module) {
  const { ready } = require('./src/db');
  const port = Number(process.env.PORT || 3000);
  ready.then(() => app.listen(port, () => {
    console.log(`HZM AI Research Portal running at http://localhost:${port}`);
  })).catch(error => {
    console.error('Database initialization failed:', error);
    process.exit(1);
  });
}

module.exports = app;
