"""Builds a read-only 64KB FAT12 virtual USB flash drive C header (firmware/esp32s3-hid/msc_disk.h)
containing:
  - 病历键盘助手.exe (compiled single-file Win7/10/11 companion helper)
  - 使用说明.txt (UTF-8 with BOM instructions)
  - Win7串口驱动.inf (Win7 USB-CDC driver using Microsoft built-in usbser.sys)
  - AUTORUN.INF (sets Explorer drive label & icon)
Includes full VFAT UTF-16LE Long File Name (LFN) directory entries + dual FAT12 tables for Windows chkdsk compliance.
"""
import pathlib
import struct

ROOT = pathlib.Path(__file__).resolve().parent.parent
SECTOR_SIZE = 512
TOTAL_SECTORS = 128          # 64 KB total virtual disk (fits easily in 16MB Flash PROGMEM, 0 bytes RAM)
RESERVED_SECTORS = 1         # Boot sector at LBA 0
NUM_FATS = 2                 # Dual FAT copies for strict Windows compatibility
SECTORS_PER_FAT = 1          # 1 sector = 512B -> holds up to 341 FAT12 entries (> 128 sectors)
MAX_ROOT_ENTRIES = 32        # 32 * 32B = 1024B = 2 sectors
ROOT_DIR_SECTORS = (MAX_ROOT_ENTRIES * 32) // SECTOR_SIZE
DATA_START_SECTOR = RESERVED_SECTORS + NUM_FATS * SECTORS_PER_FAT + ROOT_DIR_SECTORS  # 1 + 2 + 2 = 5


def fat_date(y, m, d):
    return ((y - 1980) << 9) | (m << 5) | d


def fat_time(h, mi, s):
    return (h << 11) | (mi << 5) | (s // 2)


def lfn_checksum(short11: bytes) -> int:
    assert len(short11) == 11
    s = 0
    for b in short11:
        s = (((s & 1) << 7) + (s >> 1) + b) & 0xFF
    return s


def make_lfn_entries(long_name: str, short11: bytes) -> list[bytes]:
    chk = lfn_checksum(short11)
    u16 = [ord(c) for c in long_name]
    # Null-terminate and pad with 0xFFFF to multiple of 13 UTF-16 code units if not exact multiple
    if len(u16) % 13 != 0:
        u16.append(0x0000)
        while len(u16) % 13 != 0:
            u16.append(0xFFFF)
    chunks = [u16[i:i + 13] for i in range(0, len(u16), 13)]
    entries = []
    total = len(chunks)
    for idx in range(total, 0, -1):
        ch = chunks[idx - 1]
        ord_byte = idx | (0x40 if idx == total else 0x00)
        entry = bytearray(32)
        entry[0] = ord_byte
        for j in range(5):
            struct.pack_into("<H", entry, 1 + j * 2, ch[j])
        entry[11] = 0x0F  # ATTR_LONG_NAME
        entry[12] = 0x00
        entry[13] = chk
        for j in range(6):
            struct.pack_into("<H", entry, 14 + j * 2, ch[5 + j])
        struct.pack_into("<H", entry, 26, 0)
        for j in range(2):
            struct.pack_into("<H", entry, 28 + j * 2, ch[11 + j])
        entries.append(bytes(entry))
    return entries


def make_sfn_entry(short11: bytes, attr: int, start_cluster: int, size: int) -> bytes:
    entry = bytearray(32)
    entry[0:11] = short11
    entry[11] = attr
    t = fat_time(12, 0, 0)
    d = fat_date(2026, 12, 8)
    struct.pack_into("<H", entry, 14, t)
    struct.pack_into("<H", entry, 16, d)
    struct.pack_into("<H", entry, 18, d)
    struct.pack_into("<H", entry, 22, t)
    struct.pack_into("<H", entry, 24, d)
    struct.pack_into("<H", entry, 26, start_cluster)
    struct.pack_into("<I", entry, 28, size)
    return bytes(entry)


def set_fat12_entry(fat: bytearray, cluster: int, value: int):
    value &= 0xFFF
    offset = cluster + (cluster // 2)
    if cluster & 1:
        fat[offset] = (fat[offset] & 0x0F) | ((value << 4) & 0xF0)
        fat[offset + 1] = (value >> 4) & 0xFF
    else:
        fat[offset] = value & 0xFF
        fat[offset + 1] = (fat[offset + 1] & 0xF0) | ((value >> 8) & 0x0F)


def get_fat12_entry(fat: bytes, cluster: int) -> int:
    offset = cluster + (cluster // 2)
    raw = fat[offset] | (fat[offset + 1] << 8)
    return (raw >> 4) & 0xFFF if (cluster & 1) else (raw & 0xFFF)


def main():
    exe_bytes = (ROOT / "desktop/ClinicalHidHelper.exe").read_bytes()
    inf_bytes = (ROOT / "desktop/win7-usbser.inf").read_bytes()

    readme_text = (
        "\ufeff【临床工作站 · ESP32-S3 病历硬件键盘内置U盘】\r\n\r\n"
        "1. 模式 1（默认推荐 · 全中文输入法通杀，0.1秒整段秒贴）：\r\n"
        "   - 直接双击本U盘内的「病历键盘助手.exe」（仅16KB，无需安装，零联网，不写注册表）。\r\n"
        "   - 电脑右下角托盘出现绿色十字图标后，无需切换微软拼音/搜狗/微信输入法，\r\n"
        "     在手机或电脑 Chrome/Edge 连接蓝牙「Clinical-Workstation-HID」即可秒贴病历。\r\n"
        "   - 右键托盘绿色十字图标可切换为「原生 Unicode 逐字注入」（兼容禁用粘贴的老 HIS）。\r\n\r\n"
        "2. 模式 2（严苛内网免软件兜底）：\r\n"
        "   - 若医院电脑完全禁止运行任何 exe，无需打开本U盘程序；\r\n"
        "   - 在网页「病历硬件键盘」面板切换为「模式 2：纯硬件 GBK 内码」，并将电脑切到美式英文键盘即可。\r\n\r\n"
        "3. Windows 7 提示：\r\n"
        "   - Win10 / Win11 插左侧 USB 口完全免驱；\r\n"
        "   - Win7 如设备管理器提示未知串口，右键本盘「Win7串口驱动.inf」点“安装”即可。\r\n"
    )
    readme_bytes = readme_text.encode("utf-8")

    autorun_bytes = (
        "[autorun]\r\n"
        "label=ClinicalHID\r\n"
        "icon=HELPER~1.EXE,0\r\n"
    ).encode("ascii")

    files = [
        # (long_name_or_None, short_11_bytes, attr, content_bytes)
        ("病历键盘助手.exe", b"HELPER~1EXE", 0x21, exe_bytes),       # Read-only + Archive
        ("使用说明.txt",     b"README~1TXT", 0x21, readme_bytes),    # Read-only + Archive
        ("Win7串口驱动.inf", b"WIN7US~1INF", 0x21, inf_bytes),       # Read-only + Archive
        (None,              b"AUTORUN INF", 0x23, autorun_bytes),   # Read-only + Hidden + Archive
    ]

    disk = bytearray(TOTAL_SECTORS * SECTOR_SIZE)

    # 1. Boot Sector (BPB)
    boot = bytearray(SECTOR_SIZE)
    boot[0:3] = b"\xEB\x3C\x90"
    boot[3:11] = b"MSDOS5.0"
    struct.pack_into("<H", boot, 11, SECTOR_SIZE)       # BytesPerSec
    boot[13] = 1                                        # SecPerClus
    struct.pack_into("<H", boot, 14, RESERVED_SECTORS)  # RsvdSecCnt
    boot[16] = NUM_FATS                                 # NumFATs
    struct.pack_into("<H", boot, 17, MAX_ROOT_ENTRIES)  # RootEntCnt
    struct.pack_into("<H", boot, 19, TOTAL_SECTORS)     # TotSec16
    boot[21] = 0xF8                                     # Media
    struct.pack_into("<H", boot, 22, SECTORS_PER_FAT)   # FATSz16
    struct.pack_into("<H", boot, 24, 16)                # SecPerTrk
    struct.pack_into("<H", boot, 26, 2)                 # NumHeads
    struct.pack_into("<I", boot, 28, 0)                 # HiddSec
    struct.pack_into("<I", boot, 32, 0)                 # TotSec32
    boot[36] = 0x00                                     # DrvNum (removable)
    boot[37] = 0x00
    boot[38] = 0x29                                     # BootSig
    struct.pack_into("<I", boot, 39, 0x20261208)        # VolID
    boot[43:54] = b"CLINICALHID"                        # VolLab (11 chars)
    boot[54:62] = b"FAT12   "                           # FilSysType
    boot[510:512] = b"\x55\xAA"
    disk[0:SECTOR_SIZE] = boot

    # 2. Allocate clusters & populate FAT12 + Root Directory
    fat = bytearray(SECTORS_PER_FAT * SECTOR_SIZE)
    set_fat12_entry(fat, 0, 0xFF8)
    set_fat12_entry(fat, 1, 0xFFF)

    root_entries = []
    # Volume label entry
    root_entries.append(make_sfn_entry(b"CLINICALHID", 0x08, 0, 0))

    next_cluster = 2
    placed_records = []
    for long_name, short11, attr, content in files:
        num_clusters = max(1, (len(content) + SECTOR_SIZE - 1) // SECTOR_SIZE)
        start_cluster = next_cluster
        assert DATA_START_SECTOR + (start_cluster - 2) + num_clusters <= TOTAL_SECTORS, "Disk image full!"

        for i in range(num_clusters):
            c = start_cluster + i
            nxt = 0xFFF if (i == num_clusters - 1) else (c + 1)
            set_fat12_entry(fat, c, nxt)
            sec_lba = DATA_START_SECTOR + (c - 2)
            chunk = content[i * SECTOR_SIZE:(i + 1) * SECTOR_SIZE]
            disk[sec_lba * SECTOR_SIZE:sec_lba * SECTOR_SIZE + len(chunk)] = chunk

        if long_name:
            root_entries.extend(make_lfn_entries(long_name, short11))
        root_entries.append(make_sfn_entry(short11, attr, start_cluster, len(content)))
        placed_records.append((long_name or short11.decode("ascii"), start_cluster, len(content), content))
        next_cluster += num_clusters

    assert len(root_entries) <= MAX_ROOT_ENTRIES, f"Too many root dir entries: {len(root_entries)}"

    # Write FAT1 and FAT2
    disk[RESERVED_SECTORS * SECTOR_SIZE:(RESERVED_SECTORS + 1) * SECTOR_SIZE] = fat
    disk[(RESERVED_SECTORS + 1) * SECTOR_SIZE:(RESERVED_SECTORS + 2) * SECTOR_SIZE] = fat

    # Write Root Directory
    root_offset = (RESERVED_SECTORS + NUM_FATS * SECTORS_PER_FAT) * SECTOR_SIZE
    for idx, ent in enumerate(root_entries):
        disk[root_offset + idx * 32:root_offset + (idx + 1) * 32] = ent

    # 3. Self-verify FAT12 cluster chains & exact byte-for-byte file extraction
    for name, start_c, size, expected in placed_records:
        extracted = bytearray()
        c = start_c
        while 2 <= c < 0xFF8:
            sec_lba = DATA_START_SECTOR + (c - 2)
            extracted.extend(disk[sec_lba * SECTOR_SIZE:(sec_lba + 1) * SECTOR_SIZE])
            c = get_fat12_entry(fat, c)
        assert bytes(extracted[:size]) == expected, f"FAT12 verification failed for {name}!"

    used_sectors = DATA_START_SECTOR + (next_cluster - 2)

    # Emit compact C header storing only non-zero sectors (`used_sectors`), zero-filling trailing empty sectors in onRead!
    trimmed_bytes = bytes(disk[:used_sectors * SECTOR_SIZE])
    out_h = ROOT / "firmware/esp32s3-hid/msc_disk.h"
    lines = [
        "#pragma once",
        "#include <stdint.h>",
        "#include <stddef.h>",
        "#include <pgmspace.h>",
        "",
        f"// Auto-generated read-only FAT12 virtual USB flash drive ({TOTAL_SECTORS} sectors = {TOTAL_SECTORS * SECTOR_SIZE // 1024}KB,",
        f"// only {used_sectors} active sectors = {len(trimmed_bytes)} bytes stored in Flash, trailing sectors read as 0x00).",
        f"static constexpr uint32_t MSC_DISK_SECTOR_COUNT = {TOTAL_SECTORS};",
        f"static constexpr uint16_t MSC_DISK_SECTOR_SIZE  = {SECTOR_SIZE};",
        f"static constexpr uint32_t MSC_DISK_STORED_BYTES = {len(trimmed_bytes)};",
        "",
        "static const uint8_t MSC_DISK_IMAGE[MSC_DISK_STORED_BYTES] PROGMEM = {",
    ]
    row = []
    for b in trimmed_bytes:
        row.append(f"0x{b:02X}")
        if len(row) == 16:
            lines.append("  " + ",".join(row) + ",")
            row = []
    if row:
        lines.append("  " + ",".join(row) + ",")
    lines.append("};\n")
    out_h.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    print(f"Generated {out_h} (virtual={TOTAL_SECTORS * SECTOR_SIZE // 1024}KB, stored={len(trimmed_bytes):,}B, entries={len(root_entries)}/{MAX_ROOT_ENTRIES})")


if __name__ == "__main__":
    main()
