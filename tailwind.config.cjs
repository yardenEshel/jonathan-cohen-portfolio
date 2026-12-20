// Builds dist/output.css (npx tailwindcss@3.2.7 -c tailwind.config.cjs -i src/input.css -o dist/output.css --minify).
// Same settings as the CDN config the pages used to run in the browser.
module.exports = {
  content: ["./index.html", "./dist/*.html", "./js/*.js"],
  theme: {
    extend: {
      fontFamily: {
        nothingyoucoulddo: ["Nothing You Could Do", "cursive"],
        signika: ["Signika", "sans-serif"],
      },
    },
  },
  plugins: [],
};
