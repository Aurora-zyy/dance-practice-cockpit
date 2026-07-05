import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{js,ts,jsx,tsx,mdx}", "./components/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        studio: {
          floor: "#0f1115",
          wall: "#171a21",
          rail: "#242a34",
          line: "#3a4150",
          chalk: "#f2efe6",
          muted: "#a3aab8",
          amber: "#f2b84b",
          coral: "#ff6f61",
          mint: "#74d3ae"
        }
      },
      boxShadow: {
        glow: "0 0 0 1px rgba(242, 184, 75, 0.22), 0 18px 50px rgba(0, 0, 0, 0.42)"
      }
    }
  },
  plugins: []
};

export default config;
