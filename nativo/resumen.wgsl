// ---------------------------------------------------------------- resúmenes (familia 1)
//
//   0x101 md5    a0 estado (4 u32), a1 datos, a2 bloques de 64 bytes
//   0x102 sha1   a0 estado (5 u32), igual
//   0x103 sha256 a0 estado (8 u32), igual
//   0x104 sha512 a0 estado (8 u64), a1 datos, a2 bloques de 128 bytes
//   0x105 sha3   a0 estado de Keccak (25 u64), a1 datos, a2 bloques, a3 bytes por bloque (múltiplo de
//                8, hasta 200): xor de cada bloque en el estado y Keccak-f[1600]
//   0x106 crc32  a0 crc, a1 datos, a2 bytes, a3 0: reflejado (0xedb88320, el de gzip y crc32) o
//                1: directo (0x04c11db7, el de cksum). Devuelve 0 y el crc en a1.
// Cada función hace lo mismo que la de busybox con esos bloques (libbb/hash_md5_sha.c, crc32.c);
// el principio y el final (relleno, longitud) los sigue haciendo el programa.
fn md5_bloque(h: vec4<u32>, m: array<u32, 16>) -> vec4<u32> {
  var a = h.x; var b = h.y; var c = h.z; var d = h.w;
  { let t = a + ((b & c) | (~b & d)) + 0xd76aa478u + m[0]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0xe8c7b756u + m[1]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0x242070dbu + m[2]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0xc1bdceeeu + m[3]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((b & c) | (~b & d)) + 0xf57c0fafu + m[4]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0x4787c62au + m[5]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0xa8304613u + m[6]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0xfd469501u + m[7]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((b & c) | (~b & d)) + 0x698098d8u + m[8]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0x8b44f7afu + m[9]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0xffff5bb1u + m[10]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0x895cd7beu + m[11]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((b & c) | (~b & d)) + 0x6b901122u + m[12]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0xfd987193u + m[13]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0xa679438eu + m[14]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0x49b40821u + m[15]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((d & b) | (~d & c)) + 0xf61e2562u + m[1]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0xc040b340u + m[6]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0x265e5a51u + m[11]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0xe9b6c7aau + m[0]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + ((d & b) | (~d & c)) + 0xd62f105du + m[5]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0x02441453u + m[10]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0xd8a1e681u + m[15]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0xe7d3fbc8u + m[4]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + ((d & b) | (~d & c)) + 0x21e1cde6u + m[9]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0xc33707d6u + m[14]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0xf4d50d87u + m[3]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0x455a14edu + m[8]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + ((d & b) | (~d & c)) + 0xa9e3e905u + m[13]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0xfcefa3f8u + m[2]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0x676f02d9u + m[7]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0x8d2a4c8au + m[12]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + (b ^ c ^ d) + 0xfffa3942u + m[5]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0x8771f681u + m[8]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0x6d9d6122u + m[11]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0xfde5380cu + m[14]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (b ^ c ^ d) + 0xa4beea44u + m[1]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0x4bdecfa9u + m[4]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0xf6bb4b60u + m[7]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0xbebfbc70u + m[10]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (b ^ c ^ d) + 0x289b7ec6u + m[13]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0xeaa127fau + m[0]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0xd4ef3085u + m[3]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0x04881d05u + m[6]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (b ^ c ^ d) + 0xd9d4d039u + m[9]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0xe6db99e5u + m[12]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0x1fa27cf8u + m[15]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0xc4ac5665u + m[2]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (c ^ (b | ~d)) + 0xf4292244u + m[0]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0x432aff97u + m[7]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0xab9423a7u + m[14]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0xfc93a039u + m[5]; b = c + ((t << 21u) | (t >> 11u)); }
  { let t = a + (c ^ (b | ~d)) + 0x655b59c3u + m[12]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0x8f0ccc92u + m[3]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0xffeff47du + m[10]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0x85845dd1u + m[1]; b = c + ((t << 21u) | (t >> 11u)); }
  { let t = a + (c ^ (b | ~d)) + 0x6fa87e4fu + m[8]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0xfe2ce6e0u + m[15]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0xa3014314u + m[6]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0x4e0811a1u + m[13]; b = c + ((t << 21u) | (t >> 11u)); }
  { let t = a + (c ^ (b | ~d)) + 0xf7537e82u + m[4]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0xbd3af235u + m[11]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0x2ad7d2bbu + m[2]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0xeb86d391u + m[9]; b = c + ((t << 21u) | (t >> 11u)); }
  return h + vec4<u32>(a, b, c, d);
}
var<private> K256: array<u32, 64> = array<u32, 64>(0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u, 0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u, 0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau, 0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u, 0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u, 0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u, 0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u, 0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u);
var<private> K512: array<vec2<u32>, 80> = array<vec2<u32>, 80>(vec2<u32>(0xd728ae22u, 0x428a2f98u), vec2<u32>(0x23ef65cdu, 0x71374491u), vec2<u32>(0xec4d3b2fu, 0xb5c0fbcfu), vec2<u32>(0x8189dbbcu, 0xe9b5dba5u), vec2<u32>(0xf348b538u, 0x3956c25bu), vec2<u32>(0xb605d019u, 0x59f111f1u), vec2<u32>(0xaf194f9bu, 0x923f82a4u), vec2<u32>(0xda6d8118u, 0xab1c5ed5u), vec2<u32>(0xa3030242u, 0xd807aa98u), vec2<u32>(0x45706fbeu, 0x12835b01u), vec2<u32>(0x4ee4b28cu, 0x243185beu), vec2<u32>(0xd5ffb4e2u, 0x550c7dc3u), vec2<u32>(0xf27b896fu, 0x72be5d74u), vec2<u32>(0x3b1696b1u, 0x80deb1feu), vec2<u32>(0x25c71235u, 0x9bdc06a7u), vec2<u32>(0xcf692694u, 0xc19bf174u), vec2<u32>(0x9ef14ad2u, 0xe49b69c1u), vec2<u32>(0x384f25e3u, 0xefbe4786u), vec2<u32>(0x8b8cd5b5u, 0x0fc19dc6u), vec2<u32>(0x77ac9c65u, 0x240ca1ccu), vec2<u32>(0x592b0275u, 0x2de92c6fu), vec2<u32>(0x6ea6e483u, 0x4a7484aau), vec2<u32>(0xbd41fbd4u, 0x5cb0a9dcu), vec2<u32>(0x831153b5u, 0x76f988dau), vec2<u32>(0xee66dfabu, 0x983e5152u), vec2<u32>(0x2db43210u, 0xa831c66du), vec2<u32>(0x98fb213fu, 0xb00327c8u), vec2<u32>(0xbeef0ee4u, 0xbf597fc7u), vec2<u32>(0x3da88fc2u, 0xc6e00bf3u), vec2<u32>(0x930aa725u, 0xd5a79147u), vec2<u32>(0xe003826fu, 0x06ca6351u), vec2<u32>(0x0a0e6e70u, 0x14292967u), vec2<u32>(0x46d22ffcu, 0x27b70a85u), vec2<u32>(0x5c26c926u, 0x2e1b2138u), vec2<u32>(0x5ac42aedu, 0x4d2c6dfcu), vec2<u32>(0x9d95b3dfu, 0x53380d13u), vec2<u32>(0x8baf63deu, 0x650a7354u), vec2<u32>(0x3c77b2a8u, 0x766a0abbu), vec2<u32>(0x47edaee6u, 0x81c2c92eu), vec2<u32>(0x1482353bu, 0x92722c85u), vec2<u32>(0x4cf10364u, 0xa2bfe8a1u), vec2<u32>(0xbc423001u, 0xa81a664bu), vec2<u32>(0xd0f89791u, 0xc24b8b70u), vec2<u32>(0x0654be30u, 0xc76c51a3u), vec2<u32>(0xd6ef5218u, 0xd192e819u), vec2<u32>(0x5565a910u, 0xd6990624u), vec2<u32>(0x5771202au, 0xf40e3585u), vec2<u32>(0x32bbd1b8u, 0x106aa070u), vec2<u32>(0xb8d2d0c8u, 0x19a4c116u), vec2<u32>(0x5141ab53u, 0x1e376c08u), vec2<u32>(0xdf8eeb99u, 0x2748774cu), vec2<u32>(0xe19b48a8u, 0x34b0bcb5u), vec2<u32>(0xc5c95a63u, 0x391c0cb3u), vec2<u32>(0xe3418acbu, 0x4ed8aa4au), vec2<u32>(0x7763e373u, 0x5b9cca4fu), vec2<u32>(0xd6b2b8a3u, 0x682e6ff3u), vec2<u32>(0x5defb2fcu, 0x748f82eeu), vec2<u32>(0x43172f60u, 0x78a5636fu), vec2<u32>(0xa1f0ab72u, 0x84c87814u), vec2<u32>(0x1a6439ecu, 0x8cc70208u), vec2<u32>(0x23631e28u, 0x90befffau), vec2<u32>(0xde82bde9u, 0xa4506cebu), vec2<u32>(0xb2c67915u, 0xbef9a3f7u), vec2<u32>(0xe372532bu, 0xc67178f2u), vec2<u32>(0xea26619cu, 0xca273eceu), vec2<u32>(0x21c0c207u, 0xd186b8c7u), vec2<u32>(0xcde0eb1eu, 0xeada7dd6u), vec2<u32>(0xee6ed178u, 0xf57d4f7fu), vec2<u32>(0x72176fbau, 0x06f067aau), vec2<u32>(0xa2c898a6u, 0x0a637dc5u), vec2<u32>(0xbef90daeu, 0x113f9804u), vec2<u32>(0x131c471bu, 0x1b710b35u), vec2<u32>(0x23047d84u, 0x28db77f5u), vec2<u32>(0x40c72493u, 0x32caab7bu), vec2<u32>(0x15c9bebcu, 0x3c9ebe0au), vec2<u32>(0x9c100d4cu, 0x431d67c4u), vec2<u32>(0xcb3e42b6u, 0x4cc5d4beu), vec2<u32>(0xfc657e2au, 0x597f299cu), vec2<u32>(0x3ad6faecu, 0x5fcb6fabu), vec2<u32>(0x4a475817u, 0x6c44198cu));
var<private> KRC: array<vec2<u32>, 24> = array<vec2<u32>, 24>(vec2<u32>(0x00000001u, 0x00000000u), vec2<u32>(0x00008082u, 0x00000000u), vec2<u32>(0x0000808au, 0x80000000u), vec2<u32>(0x80008000u, 0x80000000u), vec2<u32>(0x0000808bu, 0x00000000u), vec2<u32>(0x80000001u, 0x00000000u), vec2<u32>(0x80008081u, 0x80000000u), vec2<u32>(0x00008009u, 0x80000000u), vec2<u32>(0x0000008au, 0x00000000u), vec2<u32>(0x00000088u, 0x00000000u), vec2<u32>(0x80008009u, 0x00000000u), vec2<u32>(0x8000000au, 0x00000000u), vec2<u32>(0x8000808bu, 0x00000000u), vec2<u32>(0x0000008bu, 0x80000000u), vec2<u32>(0x00008089u, 0x80000000u), vec2<u32>(0x00008003u, 0x80000000u), vec2<u32>(0x00008002u, 0x80000000u), vec2<u32>(0x00000080u, 0x80000000u), vec2<u32>(0x0000800au, 0x00000000u), vec2<u32>(0x8000000au, 0x80000000u), vec2<u32>(0x80008081u, 0x80000000u), vec2<u32>(0x00008080u, 0x80000000u), vec2<u32>(0x80000001u, 0x00000000u), vec2<u32>(0x80008008u, 0x80000000u));
var<private> W: array<u32, 80>;
var<private> W2: array<vec2<u32>, 80>;
var<private> HS: array<u32, 16>;
var<private> KS: array<vec2<u32>, 25>;
var<private> TCRC: array<u32, 256>;

fn rotl(x: u32, n: u32) -> u32 { return (x << n) | (x >> (32u - n)); }
fn rotr(x: u32, n: u32) -> u32 { return (x >> n) | (x << (32u - n)); }

fn sha1_bloque() {
  for (var t = 16u; t < 80u; t++) { W[t] = rotl(W[t - 3u] ^ W[t - 8u] ^ W[t - 14u] ^ W[t - 16u], 1u); }
  var a = HS[0]; var b = HS[1]; var c = HS[2]; var d = HS[3]; var e = HS[4];
  for (var t = 0u; t < 80u; t++) {
    var f: u32; var k: u32;
    if (t < 20u) { f = (b & c) | (~b & d); k = 0x5a827999u; }
    else if (t < 40u) { f = b ^ c ^ d; k = 0x6ed9eba1u; }
    else if (t < 60u) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdcu; }
    else { f = b ^ c ^ d; k = 0xca62c1d6u; }
    let tmp = rotl(a, 5u) + f + e + k + W[t];
    e = d; d = c; c = rotl(b, 30u); b = a; a = tmp;
  }
  HS[0] += a; HS[1] += b; HS[2] += c; HS[3] += d; HS[4] += e;
}

fn sha256_bloque() {
  for (var t = 16u; t < 64u; t++) {
    let x = W[t - 15u]; let y = W[t - 2u];
    let s0 = rotr(x, 7u) ^ rotr(x, 18u) ^ (x >> 3u);
    let s1 = rotr(y, 17u) ^ rotr(y, 19u) ^ (y >> 10u);
    W[t] = W[t - 16u] + s0 + W[t - 7u] + s1;
  }
  var a = HS[0]; var b = HS[1]; var c = HS[2]; var d = HS[3];
  var e = HS[4]; var f = HS[5]; var g = HS[6]; var h = HS[7];
  for (var t = 0u; t < 64u; t++) {
    let S1 = rotr(e, 6u) ^ rotr(e, 11u) ^ rotr(e, 25u);
    let ch = (e & f) ^ (~e & g);
    let t1 = h + S1 + ch + K256[t] + W[t];
    let S0 = rotr(a, 2u) ^ rotr(a, 13u) ^ rotr(a, 22u);
    let mj = (a & b) ^ (a & c) ^ (b & c);
    let t2 = S0 + mj;
    h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
  }
  HS[0] += a; HS[1] += b; HS[2] += c; HS[3] += d; HS[4] += e; HS[5] += f; HS[6] += g; HS[7] += h;
}

// 64 bits: rotación a la derecha (0 < n < 64) y desplazamiento
fn r64(x: vec2<u32>, n: u32) -> vec2<u32> {
  if (n == 32u) { return x.yx; }
  if (n < 32u) { return vec2<u32>((x.x >> n) | (x.y << (32u - n)), (x.y >> n) | (x.x << (32u - n))); }
  let m = n - 32u;
  return vec2<u32>((x.y >> m) | (x.x << (32u - m)), (x.x >> m) | (x.y << (32u - m)));
}
fn s64(x: vec2<u32>, n: u32) -> vec2<u32> { return vec2<u32>((x.x >> n) | (x.y << (32u - n)), x.y >> n); }   // 0 < n < 32
fn l64(x: vec2<u32>, n: u32) -> vec2<u32> {   // rotación a la izquierda, 0 <= n < 64
  if (n == 0u) { return x; }
  return r64(x, 64u - n);
}

fn sha512_bloque() {
  for (var t = 16u; t < 80u; t++) {
    let x = W2[t - 15u]; let y = W2[t - 2u];
    let s0 = r64(x, 1u) ^ r64(x, 8u) ^ s64(x, 7u);
    let s1 = r64(y, 19u) ^ r64(y, 61u) ^ s64(y, 6u);
    W2[t] = add64(add64(W2[t - 16u], s0), add64(W2[t - 7u], s1));
  }
  var v: array<vec2<u32>, 8>;
  for (var i = 0u; i < 8u; i++) { v[i] = vec2<u32>(HS[2u * i], HS[2u * i + 1u]); }
  for (var t = 0u; t < 80u; t++) {
    let e = v[4]; let a = v[0];
    let S1 = r64(e, 14u) ^ r64(e, 18u) ^ r64(e, 41u);
    let ch = (e & v[5]) ^ (~e & v[6]);
    let t1 = add64(add64(add64(v[7], S1), add64(ch, K512[t])), W2[t]);
    let S0 = r64(a, 28u) ^ r64(a, 34u) ^ r64(a, 39u);
    let mj = (a & v[1]) ^ (a & v[2]) ^ (v[1] & v[2]);
    let t2 = add64(S0, mj);
    v[7] = v[6]; v[6] = v[5]; v[5] = v[4]; v[4] = add64(v[3], t1);
    v[3] = v[2]; v[2] = v[1]; v[1] = v[0]; v[0] = add64(t1, t2);
  }
  for (var i = 0u; i < 8u; i++) {
    let r = add64(vec2<u32>(HS[2u * i], HS[2u * i + 1u]), v[i]);
    HS[2u * i] = r.x; HS[2u * i + 1u] = r.y;
  }
}
fn keccak() {
  for (var r = 0u; r < 24u; r++) {
    var C: array<vec2<u32>, 5>;
    for (var x = 0u; x < 5u; x++) { C[x] = KS[x] ^ KS[x + 5u] ^ KS[x + 10u] ^ KS[x + 15u] ^ KS[x + 20u]; }
    for (var x = 0u; x < 5u; x++) {
      let D = C[(x + 4u) % 5u] ^ l64(C[(x + 1u) % 5u], 1u);
      for (var y = 0u; y < 25u; y += 5u) { KS[x + y] = KS[x + y] ^ D; }
    }
    var B: array<vec2<u32>, 25>;
    B[0u] = l64(KS[0u], 0u);
    B[16u] = l64(KS[5u], 36u);
    B[7u] = l64(KS[10u], 3u);
    B[23u] = l64(KS[15u], 41u);
    B[14u] = l64(KS[20u], 18u);
    B[10u] = l64(KS[1u], 1u);
    B[1u] = l64(KS[6u], 44u);
    B[17u] = l64(KS[11u], 10u);
    B[8u] = l64(KS[16u], 45u);
    B[24u] = l64(KS[21u], 2u);
    B[20u] = l64(KS[2u], 62u);
    B[11u] = l64(KS[7u], 6u);
    B[2u] = l64(KS[12u], 43u);
    B[18u] = l64(KS[17u], 15u);
    B[9u] = l64(KS[22u], 61u);
    B[5u] = l64(KS[3u], 28u);
    B[21u] = l64(KS[8u], 55u);
    B[12u] = l64(KS[13u], 25u);
    B[3u] = l64(KS[18u], 21u);
    B[19u] = l64(KS[23u], 56u);
    B[15u] = l64(KS[4u], 27u);
    B[6u] = l64(KS[9u], 20u);
    B[22u] = l64(KS[14u], 39u);
    B[13u] = l64(KS[19u], 8u);
    B[4u] = l64(KS[24u], 14u);
    for (var y = 0u; y < 25u; y += 5u) {
      for (var x = 0u; x < 5u; x++) { KS[x + y] = B[x + y] ^ (~B[(x + 1u) % 5u + y] & B[(x + 2u) % 5u + y]); }
    }
    KS[0] = KS[0] ^ KRC[r];
  }
}

fn crc_tabla(directo: bool) {
  for (var i = 0u; i < 256u; i++) {
    var c = select(i, i << 24u, directo);
    for (var j = 0u; j < 8u; j++) {
      if (directo) { c = select(c << 1u, (c << 1u) ^ 0x04c11db7u, (c & 0x80000000u) != 0u); }
      else { c = select(c >> 1u, (c >> 1u) ^ 0xedb88320u, (c & 1u) != 0u); }
    }
    TCRC[i] = c;
  }
}

@compute @workgroup_size(64)
fn nat_resumen(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (!nat_empieza(gid.x, 1u)) { return; }
  let f = nat_fn();
  let n = argn(2u);
  var bs = 64u;
  if (f == 4u) { bs = 128u; }
  if (f == 5u) { bs = argu(3u); }
  if (f == 6u) { bs = 1u; }
  if (f < 1u || f > 6u) { nat_acaba(ENOSYS); return; }
  if (bs == 0u || bs > 200u || ((bs & 7u) != 0u && f == 5u) || n == BAD || n > NAT_MAX / bs) { nat_acaba(EINVAL); return; }
  let lctx = select(select(select(select(select(0u, 200u, f == 5u), 64u, f == 4u), 32u, f == 3u), 20u, f == 2u), 16u, f == 1u);
  flujo(0u, arg(0u), lctx, true);
  flujo(1u, arg(1u), n * bs, false);
  if (!flujos_listos()) { nat_acaba(EFAULT); return; }
  if (f == 6u) {
    let directo = argu(3u) != 0u;
    crc_tabla(directo);
    var c = argu(0u);
    for (var i = 0u; i < n && !FALLO; i++) {
      let b = rd8(1u, i);
      if (directo) { c = (c << 8u) ^ TCRC[(c >> 24u) ^ b]; }
      else { c = TCRC[(c ^ b) & 0xffu] ^ (c >> 8u); }
    }
    if (!FALLO) { xset(11u, vec2<u32>(c, 0u)); }
    nat_acaba(0u);
    return;
  }
  // El estado, de la memoria del programa
  let pal = select(select(8u, 16u, f == 4u), 5u, f == 2u);
  if (f == 1u) { for (var i = 0u; i < 4u; i++) { HS[i] = rd32(0u, 4u * i); } }
  else if (f == 5u) { for (var i = 0u; i < 25u; i++) { KS[i] = rd64(0u, 8u * i); } }
  else { for (var i = 0u; i < pal; i++) { HS[i] = rd32(0u, 4u * i); } }
  for (var b = 0u; b < n && !FALLO; b++) {
    let o = b * bs;
    if (f == 1u) {
      var m: array<u32, 16>;
      for (var j = 0u; j < 16u; j++) { m[j] = rd32(1u, o + 4u * j); }
      let r = md5_bloque(vec4<u32>(HS[0], HS[1], HS[2], HS[3]), m);
      HS[0] = r.x; HS[1] = r.y; HS[2] = r.z; HS[3] = r.w;
    } else if (f == 2u || f == 3u) {
      for (var j = 0u; j < 16u; j++) { W[j] = bswap(rd32(1u, o + 4u * j)); }
      if (f == 2u) { sha1_bloque(); } else { sha256_bloque(); }
    } else if (f == 4u) {
      for (var j = 0u; j < 16u; j++) { W2[j] = vec2<u32>(bswap(rd32(1u, o + 8u * j + 4u)), bswap(rd32(1u, o + 8u * j))); }
      sha512_bloque();
    } else {
      for (var j = 0u; j < bs / 8u; j++) { KS[j] = KS[j] ^ rd64(1u, o + 8u * j); }
      keccak();
    }
  }
  if (FALLO) { nat_acaba(EFAULT); return; }
  if (f == 5u) { for (var i = 0u; i < 25u; i++) { wr64(0u, 8u * i, KS[i]); } }
  else if (f == 1u) { for (var i = 0u; i < 4u; i++) { wr32(0u, 4u * i, HS[i]); } }
  else { for (var i = 0u; i < pal; i++) { wr32(0u, 4u * i, HS[i]); } }
  nat_acaba(0u);
}
