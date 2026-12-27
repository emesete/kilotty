// EXPERIMENTO: no forma parte de nativo/. Ver README.md.
//
// La misma idea que la GPU (un solo programa hace la orden para todas las sesiones a la vez, con los
// ficheros ya en memoria), pero en la CPU. Sin crear procesos: 32 hilos que ya están en marcha.
//
//   g++ -O3 -march=native -std=c++20 -pthread bloque.cpp -o bloque
//   ./bloque N BYTES [HILOS] [REPS] > salida.json
//   ./bloque N BYTES HILOS 0 CARPETA          solo escribe CARPETA/i/t (para medir GNU con los mismos datos)
//
// Es código sencillo a propósito: sin instrucciones vectoriales a mano, sin juntar etapas de una tubería
// (cada una deja su salida en memoria y la siguiente la lee) y sin repartir un fichero entre varios hilos.
// Solo sabe hacer las cinco líneas de abajo. La de awk es una cuenta por el primer campo escrita a mano,
// no un intérprete de awk.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <functional>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <vector>
using std::string; using std::string_view; using std::vector;

// ---------- los mismos datos que nativo/datos.js ----------
static uint32_t xs(uint32_t x) { x ^= x << 13; x ^= x >> 17; x ^= x << 5; return x; }
static vector<string> vocabulario() {
  vector<string> v; uint32_t x = 12345;
  for (int i = 0; i < 5000; i++) {
    x = xs(x); int n = 2 + x % 8; string w;
    for (int k = 0; k < n; k++) { x = xs(x); w += char('a' + x % 26); }
    v.push_back(w);
  }
  return v;
}
static string texto(uint32_t id, size_t bytes, const vector<string>& v) {
  uint32_t x = (id + 1) * 2654435761u; if (!x) x = 1;
  string out; out.reserve(bytes + 128);
  while (out.size() < bytes) {
    x = xs(x); int nw = 1 + x % 12;
    for (int i = 0; i < nw; i++) { x = xs(x); if (i) out += ' '; out += v[x % 5000]; }
    out += '\n';
  }
  return out;
}

// ---------- las órdenes: de un trozo de memoria a otro ----------
template <class F> static void lineas(string_view t, F f) {
  const char *p = t.data(), *fin = p + t.size();
  while (p < fin) {
    const char* q = (const char*)memchr(p, '\n', fin - p); if (!q) q = fin;
    f(string_view(p, q - p)); p = q + 1;
  }
}

static void wc_l(string_view t, string& s) { s += std::to_string(std::count(t.begin(), t.end(), '\n')); s += " t\n"; }

static void grep_c(string_view pat, string_view t, string& s) {
  size_t n = 0; const char *p = t.data(), *fin = p + t.size();
  while (p < fin) {
    const char* m = (const char*)memmem(p, fin - p, pat.data(), pat.size()); if (!m) break;
    n++; const char* q = (const char*)memchr(m, '\n', fin - m); if (!q) break;
    p = q + 1;
  }
  s += std::to_string(n); s += '\n';
}

static const uint32_t K5[64] = {
  0xd76aa478,0xe8c7b756,0x242070db,0xc1bdceee,0xf57c0faf,0x4787c62a,0xa8304613,0xfd469501,0x698098d8,0x8b44f7af,0xffff5bb1,0x895cd7be,0x6b901122,0xfd987193,0xa679438e,0x49b40821,
  0xf61e2562,0xc040b340,0x265e5a51,0xe9b6c7aa,0xd62f105d,0x02441453,0xd8a1e681,0xe7d3fbc8,0x21e1cde6,0xc33707d6,0xf4d50d87,0x455a14ed,0xa9e3e905,0xfcefa3f8,0x676f02d9,0x8d2a4c8a,
  0xfffa3942,0x8771f681,0x6d9d6122,0xfde5380c,0xa4beea44,0x4bdecfa9,0xf6bb4b60,0xbebfbc70,0x289b7ec6,0xeaa127fa,0xd4ef3085,0x04881d05,0xd9d4d039,0xe6db99e5,0x1fa27cf8,0xc4ac5665,
  0xf4292244,0x432aff97,0xab9423a7,0xfc93a039,0x655b59c3,0x8f0ccc92,0xffeff47d,0x85845dd1,0x6fa87e4f,0xfe2ce6e0,0xa3014314,0x4e0811a1,0xf7537e82,0xbd3af235,0x2ad7d2bb,0xeb86d391};
static inline uint32_t rol(uint32_t x, int n) { return x << n | x >> (32 - n); }
static void md5_bloques(uint32_t h[4], const uint8_t* p, size_t n) {
  for (; n; n--, p += 64) {
    uint32_t w[16]; memcpy(w, p, 64);
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3];
#define P(f, a, b, c, d, i, g, r) a = b + rol(a + (f) + K5[i] + w[g], r);
#define R4(F, i, g0, dg, r0, r1, r2, r3) \
    P(F(b,c,d), a,b,c,d, i,   (g0)&15,        r0) P(F(a,b,c), d,a,b,c, i+1, (g0+dg)&15,   r1) \
    P(F(d,a,b), c,d,a,b, i+2, (g0+2*dg)&15,   r2) P(F(c,d,a), b,c,d,a, i+3, (g0+3*dg)&15, r3)
#define F1(x,y,z) (z ^ (x & (y ^ z)))
#define F2(x,y,z) ((x & z) + (y & ~z))
#define F3(x,y,z) (x ^ y ^ z)
#define F4(x,y,z) (y ^ (x | ~z))
    R4(F1, 0, 0,1, 7,12,17,22) R4(F1, 4, 4,1, 7,12,17,22) R4(F1, 8, 8,1, 7,12,17,22) R4(F1,12,12,1, 7,12,17,22)
    R4(F2,16, 1,5, 5,9,14,20)  R4(F2,20, 5,5, 5,9,14,20)  R4(F2,24, 9,5, 5,9,14,20)  R4(F2,28,13,5, 5,9,14,20)
    R4(F3,32, 5,3, 4,11,16,23) R4(F3,36, 1,3, 4,11,16,23) R4(F3,40,13,3, 4,11,16,23) R4(F3,44, 9,3, 4,11,16,23)
    R4(F4,48, 0,7, 6,10,15,21) R4(F4,52,12,7, 6,10,15,21) R4(F4,56, 8,7, 6,10,15,21) R4(F4,60, 4,7, 6,10,15,21)
    h[0] += a; h[1] += b; h[2] += c; h[3] += d;
  }
}
static void md5sum(string_view t, const char* nombre, string& s) {
  uint32_t h[4] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476};
  size_t ent = t.size() / 64, resto = t.size() % 64;
  md5_bloques(h, (const uint8_t*)t.data(), ent);
  uint8_t f[128] = {}; memcpy(f, t.data() + ent * 64, resto); f[resto] = 0x80;
  size_t nf = resto < 56 ? 1 : 2; uint64_t bits = t.size() * 8; memcpy(f + nf * 64 - 8, &bits, 8);
  md5_bloques(h, f, nf);
  const uint8_t* b = (const uint8_t*)h;
  for (int i = 0; i < 16; i++) { s += "0123456789abcdef"[b[i] >> 4]; s += "0123456789abcdef"[b[i] & 15]; }
  s += "  "; s += nombre; s += '\n';
}

struct Lin { uint64_t k; string_view l; };   // k: los 8 primeros bytes (sort) o el número (sort -n)
static void sort_c(string_view t, string& s) {   // LC_ALL=C sort
  static thread_local vector<Lin> v; v.clear();
  lineas(t, [&](string_view l) {
    uint64_t k = 0; memcpy(&k, l.data(), std::min<size_t>(8, l.size())); v.push_back({__builtin_bswap64(k), l});
  });
  std::sort(v.begin(), v.end(), [](const Lin& a, const Lin& b) { return a.k != b.k ? a.k < b.k : a.l < b.l; });
  for (auto& x : v) { s += x.l; s += '\n'; }
}
static void sort_rn(string_view t, string& s) {   // sort -rn, para enteros sin signo; a igual número, la línea al revés
  static thread_local vector<Lin> v; v.clear();
  lineas(t, [&](string_view l) {
    uint64_t k = 0; for (char c : l) { if (c < '0' || c > '9') break; k = k * 10 + (c - '0'); } v.push_back({k, l});
  });
  std::sort(v.begin(), v.end(), [](const Lin& a, const Lin& b) { return a.k != b.k ? a.k > b.k : a.l > b.l; });
  for (auto& x : v) { s += x.l; s += '\n'; }
}
static void head_n(int n, string_view t, string& s) {
  const char *p = t.data(), *fin = p + t.size(), *q = p;
  while (n-- && q < fin) { const char* r = (const char*)memchr(q, '\n', fin - q); q = r ? r + 1 : fin; }
  s.append(p, q - p);
}
// awk '{c[$1]++} END {for (k in c) print c[k], k}'
static void cuenta_campo1(string_view t, string& s) {
  struct H { string_view k; uint32_t n; };
  static thread_local vector<H> tab(1024); static thread_local vector<uint32_t> usados;
  usados.clear();
  auto hueco = [&](string_view k) {
    uint64_t h = 14695981039346656037ull; for (char c : k) h = (h ^ (uint8_t)c) * 1099511628211ull;
    size_t i = (h ^ h >> 32) & (tab.size() - 1);
    while (tab[i].n && tab[i].k != k) i = (i + 1) & (tab.size() - 1);
    return i;
  };
  lineas(t, [&](string_view l) {
    size_t a = 0; while (a < l.size() && (l[a] == ' ' || l[a] == '\t')) a++;
    size_t b = a; while (b < l.size() && l[b] != ' ' && l[b] != '\t') b++;
    string_view k = l.substr(a, b - a);
    size_t i = hueco(k);
    if (!tab[i].n) {
      if (usados.size() * 2 >= tab.size()) {   // crece y se rehace
        vector<H> viejos; for (uint32_t u : usados) viejos.push_back(tab[u]);
        tab.assign(tab.size() * 2, H{}); usados.clear();
        for (auto& x : viejos) { size_t j = hueco(x.k); tab[j] = x; usados.push_back(j); }
        i = hueco(k);
      }
      tab[i].k = k; usados.push_back(i);
    }
    tab[i].n++;
  });
  for (uint32_t u : usados) { s += std::to_string(tab[u].n); s += ' '; s += tab[u].k; s += '\n'; tab[u] = H{}; }
}

// ---------- los hilos, siempre en marcha ----------
struct Hilos {
  vector<std::thread> hs; std::mutex m; std::condition_variable ida, vuelta;
  const std::function<void(int)>* f = nullptr; int n = 0, tanda = 1, vivos = 0; uint64_t gen = 0; bool fin = false;
  std::atomic<int> sig{0};
  explicit Hilos(int k) {
    for (int h = 0; h < k; h++) hs.emplace_back([this] {
      uint64_t vista = 0;
      for (;;) {
        { std::unique_lock l(m); ida.wait(l, [&] { return fin || gen != vista; }); if (fin) return; vista = gen; }
        for (int a; (a = sig.fetch_add(tanda)) < n;) for (int i = a, b = std::min(n, a + tanda); i < b; i++) (*f)(i);
        { std::lock_guard l(m); if (!--vivos) vuelta.notify_one(); }
      }
    });
  }
  void todas(int cuantas, const std::function<void(int)>& g) {
    std::unique_lock l(m);
    f = &g; n = cuantas; tanda = std::max<int>(1, cuantas / (hs.size() * 8)); sig = 0; vivos = hs.size(); gen++;
    ida.notify_all(); vuelta.wait(l, [&] { return !vivos; });
  }
  ~Hilos() { { std::lock_guard l(m); fin = true; } ida.notify_all(); for (auto& h : hs) h.join(); }
};

static void json(const string& s) {
  putchar('"');
  for (unsigned char c : s) { if (c == '\n') fputs("\\n", stdout); else if (c == '"' || c == '\\') { putchar('\\'); putchar(c); } else if (c < 32 || c > 126) printf("\\u%04x", c); else putchar(c); }
  putchar('"');
}

int main(int argc, char** argv) {
  int N = argc > 1 ? atoi(argv[1]) : 256; size_t B = argc > 2 ? atol(argv[2]) : 1000000;
  int H = argc > 3 ? atoi(argv[3]) : std::thread::hardware_concurrency(), reps = argc > 4 ? atoi(argv[4]) : 3;
  auto voc = vocabulario(); vector<string> t(N);
  Hilos hilos(H);
  hilos.todas(N, [&](int i) { t[i] = texto(i, B, voc); });

  if (argc > 5) {
    string dir = argv[5];
    hilos.todas(N, [&](int i) {
      string d = dir + "/" + std::to_string(i); std::filesystem::create_directories(d);
      FILE* f = fopen((d + "/t").c_str(), "wb"); if (!f || fwrite(t[i].data(), 1, t[i].size(), f) != t[i].size() || fclose(f)) { perror("t"); exit(1); }
    });
    return 0;
  }

  struct Linea { const char* l; std::function<void(string_view, string&)> f; };
  vector<Linea> ls = {
    {"wc -l t", wc_l},
    {"grep -c ab t", [](string_view e, string& s) { grep_c("ab", e, s); }},
    {"md5sum t", [](string_view e, string& s) { md5sum(e, "t", s); }},
    {"sort t | md5sum", [](string_view e, string& s) { static thread_local string p; p.clear(); sort_c(e, p); md5sum(p, "-", s); }},
    {"awk '{c[$1]++} END {for (k in c) print c[k], k}' t | sort -rn | head -n 5", [](string_view e, string& s) {
      static thread_local string p, q; p.clear(); q.clear(); cuenta_campo1(e, p); sort_rn(p, q); head_n(5, q, s); }},
  };
  printf("{\"n\":%d,\"bytes\":%zu,\"hilos\":%d,\"reps\":%d,\"res\":[", N, B, H, reps);
  for (size_t j = 0; j < ls.size(); j++) {
    vector<double> ms; vector<string> sal;
    for (int r = 0; r < reps; r++) {
      vector<string>(N).swap(sal);
      auto t0 = std::chrono::steady_clock::now();
      hilos.todas(N, [&](int i) { ls[j].f(t[i], sal[i]); });
      ms.push_back(std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count());
    }
    auto o = ms; std::sort(o.begin(), o.end());
    fprintf(stderr, "%9.2f ms (mediana %.2f)  %s\n", o[0], o[o.size() / 2], ls[j].l);
    printf("%s{\"l\":", j ? "," : ""); json(ls[j].l);
    printf(",\"ms\":%.3f,\"mediana\":%.3f,\"out\":[", o[0], o[o.size() / 2]);
    for (int i = 0; i < N; i++) { if (i) putchar(','); json(sal[i]); }
    printf("]}");
  }
  puts("]}");
}
