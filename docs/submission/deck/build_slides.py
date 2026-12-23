"""Builds the 6-slide Intent Drift Guard deck (16:9).

Visual language follows the TerraVow hackathon deck: dark canvas, green kicker and brand mark,
bordered cards with tinted fills, numbered steps with arrows, and ALLOW / ASK / BLOCK chips.

Run alone:  python3 build_slides.py      (speaker notes come from cues.json when it exists)
build_demo.py calls build_slides(cues) after it renders the narration.

Narration segments per slide: S1 = slides 1-2, S2 = slide 3, S3-S7 live demo, S8 = slide 4,
S9 = slide 5 (security), S10 live (eval report), S11 = slide 6.
"""
import json
from pathlib import Path

from lxml import etree
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.oxml.ns import qn
from pptx.util import Inches, Pt

OUT = Path(__file__).resolve().parent
OUT_PPTX = OUT / "intent-drift-guard-slides.pptx"

# ----------------------------------------------------------------------------- theme
BG, PANEL, PANEL2, BORDER = "0B0F14", "111820", "16212B", "2A3F52"
TEXT, MUTED, GREY = "F0F4F8", "9FB3C8", "5B6B7B"
GREEN, BLUE, AMBER, RED = "3DDC97", "4DA3F0", "F2B84B", "FF7A7A"
DKGREEN, DKBLUE, DKAMBER, DKRED = "0F2E18", "0D2A4A", "3A2A0A", "3A1115"
FONT, MONO = "Calibri", "Consolas"
W, H, MX = 13.333, 7.5, 0.6
CW = W - 2 * MX
BRAND = "Intent Drift Guard"
VERDICT = {"ALLOW": (GREEN, DKGREEN), "ASK": (AMBER, DKAMBER), "BLOCK": (RED, DKRED)}
_ALIGN = {"l": PP_ALIGN.LEFT, "c": PP_ALIGN.CENTER, "r": PP_ALIGN.RIGHT}
_ANCHOR = {"t": MSO_ANCHOR.TOP, "m": MSO_ANCHOR.MIDDLE, "b": MSO_ANCHOR.BOTTOM}


# ----------------------------------------------------------------------------- primitives
def rgb(h):
    return RGBColor.from_string(h)


def text(slide, x, y, w, h, paras, size=14, color=TEXT, bold=False, align="l", anchor="t",
         shape=None, inset=0.05, font=FONT, line_sp=None):
    """Write paragraphs into a new text box, or into `shape`.

    paras: str | list of (str | list[(run_text, opts)] | dict(t=..., size=, color=, ...)).
    """
    tb = shape or slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = True
    tf.margin_left = tf.margin_right = Inches(inset)
    tf.margin_top = tf.margin_bottom = Inches(0.03)
    tf.vertical_anchor = _ANCHOR[anchor]
    if isinstance(paras, str):
        paras = [paras]
    for i, p in enumerate(paras):
        d = p if isinstance(p, dict) else {"t": p}
        runs = d["t"]
        if isinstance(runs, str):
            runs = [(runs, {})]
        para = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        para.alignment = _ALIGN[d.get("align", align)]
        para.space_after = Pt(d.get("space_after", 0))
        if d.get("line_sp", line_sp):
            para.line_spacing = d.get("line_sp", line_sp)
        for run_text, opts in runs:
            r = para.add_run()
            r.text = run_text
            f = r.font
            f.size = Pt(opts.get("size", d.get("size", size)))
            f.bold = opts.get("bold", d.get("bold", bold))
            f.name = opts.get("font", d.get("font", font))
            f.color.rgb = rgb(opts.get("color", d.get("color", color)))
    return tb


def rect(slide, x, y, w, h, fill=PANEL, line=BORDER, lw=1.0, radius=0.06,
         shape=MSO_SHAPE.ROUNDED_RECTANGLE, dash=False):
    sp = slide.shapes.add_shape(shape, Inches(x), Inches(y), Inches(w), Inches(h))
    if shape == MSO_SHAPE.ROUNDED_RECTANGLE:
        sp.adjustments[0] = min(0.5, radius / max(0.01, min(w, h)))
    if fill is None:
        sp.fill.background()
    else:
        sp.fill.solid()
        sp.fill.fore_color.rgb = rgb(fill)
    if line is None:
        sp.line.fill.background()
    else:
        sp.line.color.rgb = rgb(line)
        sp.line.width = Pt(lw)
        if dash:
            etree.SubElement(sp.line._get_or_add_ln(), qn("a:prstDash")).set("val", "dash")
    sp.shadow.inherit = False
    return sp


def set_alpha(shape, pct):
    solid = shape.fill._xPr.find(qn("a:solidFill"))
    if solid is not None:
        etree.SubElement(solid[0], qn("a:alpha")).set("val", str(int(pct * 1000)))


def card(slide, x, y, w, h, paras, fill=PANEL, line=BORDER, size=14, color=TEXT, bold=False,
         align="l", anchor="m", radius=0.08, lw=1.0, inset=0.12, font=FONT):
    sp = rect(slide, x, y, w, h, fill=fill, line=line, lw=lw, radius=radius)
    text(slide, x, y, w, h, paras, size=size, color=color, bold=bold, align=align, anchor=anchor,
         shape=sp, inset=inset, font=font)
    return sp


def chip(slide, x, y, w, label, color=GREEN, fill=DKGREEN, size=11, h=0.3, font=FONT):
    return card(slide, x, y, w, h, label, fill=fill, line=color, color=color, size=size, bold=True,
                align="c", radius=h / 2, inset=0.04, font=font)


def verdict_chip(slide, x, y, w, verdict, size=12, h=0.36):
    color, fill = VERDICT[verdict]
    return chip(slide, x, y, w, verdict, color=color, fill=fill, size=size, h=h)


def arrow(slide, x1, y1, x2, y2, color=MUTED, w=1.75):
    c = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Inches(x1), Inches(y1), Inches(x2), Inches(y2))
    c.line.color.rgb = rgb(color)
    c.line.width = Pt(w)
    etree.SubElement(c.line._get_or_add_ln(), qn("a:tailEnd")).set("type", "triangle")
    return c


def numdot(slide, x, y, n, fill=GREEN, color="04210F", d=0.38, size=14):
    return card(slide, x, y, d, d, str(n), fill=fill, line=None, size=size, color=color, bold=True,
                align="c", radius=d / 2, inset=0.0)


class Deck:
    def __init__(self):
        self.prs = Presentation()
        self.prs.slide_width, self.prs.slide_height = Inches(W), Inches(H)

    def new(self, title="", kicker="", footer="", notes="", chrome=True):
        s = self.prs.slides.add_slide(self.prs.slide_layouts[6])
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(BG)
        if notes:
            s.notes_slide.notes_text_frame.text = notes
        if kicker:
            text(s, MX, 0.3, 8, 0.32, kicker.upper(), size=12, bold=True, color=GREEN)
        if title:
            text(s, MX, 0.62, CW, 0.9, title, size=28, bold=True)
        if chrome:
            text(s, W - MX - 3.5, 0.3, 3.5, 0.32, BRAND, size=12, bold=True, color=GREEN, align="r")
            text(s, W - MX - 1.0, 7.0, 1.0, 0.3, str(len(self.prs.slides)), size=10, color=MUTED, align="r")
        if footer:
            text(s, MX, 7.0, 11.3, 0.4, footer, size=9, color=MUTED)
        return s


# ----------------------------------------------------------------------------- speaker notes
def _mmss(sec):
    return f"{int(sec // 60)}:{int(sec % 60):02d}"


def _notes(cues, key, lead=""):
    c = cues.get(key)
    body = f"{key} ({_mmss(c['start'])}-{_mmss(c['end'])}): {c['text']}" if c else ""
    return "\n\n".join(part for part in (lead, body) if part)


# ----------------------------------------------------------------------------- slides
def slide_title(D, cues):
    s = D.new(chrome=False, notes=_notes(
        cues, "", "Narration S1 starts on this slide. Move to slide 2 on 'They are fast, but they drift.'"))
    # decorative rings behind a mock verdict panel
    rect(s, 7.75, 0.95, 5.3, 5.3, fill=None, line=GREEN, lw=1.25, shape=MSO_SHAPE.OVAL)
    rect(s, 8.2, 1.4, 4.4, 4.4, fill=None, line=BLUE, lw=0.75, shape=MSO_SHAPE.OVAL)
    px, py, pw, ph = 8.0, 2.2, 4.8, 2.85
    rect(s, px, py, pw, ph, fill=PANEL, line=BORDER, lw=1.25, radius=0.1)
    text(s, px + 0.2, py + 0.14, pw - 0.4, 0.32,
         [[("IDG-3", {"bold": True, "color": BLUE}), ("   Serve catalogue reads from cache", {"color": MUTED})]],
         size=12)
    rect(s, px + 0.2, py + 0.55, pw - 0.4, 0.012, fill=BORDER, line=None, radius=0.0, shape=MSO_SHAPE.RECTANGLE)
    text(s, px + 0.2, py + 0.68, 2.0, 0.3, "DRIFT SCORE", size=10, bold=True, color=MUTED)
    text(s, px + 0.17, py + 0.88, 1.8, 0.8, "0.50", size=40, bold=True, color=AMBER)
    text(s, px + 2.05, py + 0.68, 1.4, 0.3, "VERDICT", size=10, bold=True, color=MUTED, align="r")
    verdict_chip(s, px + 3.55, py + 0.66, 1.05, "ASK", size=13, h=0.38)
    text(s, px + 2.05, py + 1.15, 2.55, 0.5, "Agent-authored, pre-flight", size=11, color=MUTED, align="r")
    # score bar: ALLOW < 0.4 <= ASK < 0.75 <= BLOCK
    bx, by, bw = px + 0.2, py + 1.85, pw - 0.4
    x = bx
    for frac, color in ((0.4, GREEN), (0.35, AMBER), (0.25, RED)):
        seg = rect(s, x, by, bw * frac - 0.03, 0.14, fill=color, line=None, radius=0.07)
        set_alpha(seg, 70)
        x += bw * frac
    rect(s, bx + bw * 0.5 - 0.025, by - 0.09, 0.05, 0.32, fill=TEXT, line=None, radius=0.0,
         shape=MSO_SHAPE.RECTANGLE)
    for val, label in ((0.0, "0"), (0.4, "0.4"), (0.75, "0.75"), (1.0, "1")):
        lx = min(max(bx + bw * val - 0.3, bx - 0.05), bx + bw - 0.55)
        text(s, lx, by + 0.18, 0.6, 0.25, label, size=9, color=MUTED, align="c" if 0 < val < 1 else
             ("l" if val == 0 else "r"))
    text(s, px + 0.2, py + 2.38, pw - 0.4, 0.35,
         [[("\u2717  ", {"bold": True}), ("3 of 5 files outside ", {}), ("src/catalogue/**", {"font": MONO})]],
         size=12, color=RED)

    text(s, MX, 0.7, 7, 0.4, "CODEGEIST 2026   \u00b7   ATLASSIAN FORGE", size=13, bold=True, color=GREEN)
    text(s, MX, 1.3, 7.4, 1.2, "Intent Drift Guard", size=58, bold=True)
    text(s, MX, 2.6, 7.0, 1.7, ["Check the plan.", "Against the intent.", "Before the code exists."],
         size=30, bold=True, color=GREEN, line_sp=1.0)
    text(s, MX, 4.45, 6.8, 1.0,
         "Pre-flight AI code changes against the intent in Jira. Intent Drift Guard scores an agent's planned "
         "change against its work item and answers ALLOW, ASK or BLOCK, with the reasons.", size=16, color=MUTED)
    x = MX
    for label, wd in (("Jira", 0.8), ("Confluence", 1.3), ("Rovo", 0.85), ("MCP", 0.8), ("Forge LLM", 1.25)):
        chip(s, x, 5.75, wd, label, color=BLUE, fill=DKBLUE, size=12, h=0.34)
        x += wd + 0.15


def slide_problem(D, cues):
    s = D.new("AI coding agents are fast, but they drift past the ticket", "The problem",
              footer="Example: seeded demo work item IDG-3, declared area src/catalogue/**. "
                     "The paths are an agent's planned change from scene 2 of the walkthrough.",
              notes=_notes(cues, "S1"))
    lx, ly, lw_, lh = MX, 1.75, 7.35, 3.85
    rect(s, lx, ly, lw_, lh, fill=PANEL, line=BORDER)
    text(s, lx + 0.2, ly + 0.12, 4.5, 0.3, "ONE AGENT'S PLAN FOR A CACHING TICKET", size=11, bold=True, color=MUTED)
    text(s, lx + 0.2, ly + 0.42, 4.6, 0.4,
         [[("Ticket:  ", {"color": MUTED}), ("Serve catalogue reads from cache", {"bold": True})]], size=15)
    text(s, lx + lw_ - 3.55, ly + 0.12, 1.3, 0.3, "DECLARED AREA", size=10, bold=True, color=MUTED, align="r")
    chip(s, lx + lw_ - 2.2, ly + 0.1, 2.0, "src/catalogue/**", size=12, h=0.34, font=MONO)
    files = [("src/catalogue/cache.ts", None), ("src/catalogue/lifetime.ts", None),
             ("infra/terraform/edge.tf", "edge deployment"), (".github/workflows/release.yml", "release pipeline"),
             ("package-lock.json", "dependency lock file")]
    for i, (path, drift) in enumerate(files):
        y = ly + 0.95 + i * 0.57
        color, fill = (RED, DKRED) if drift else (GREEN, DKGREEN)
        rect(s, lx + 0.2, y, lw_ - 0.4, 0.48, fill=fill, line=color, lw=1.0)
        text(s, lx + 0.35, y, 4.0, 0.48, path, size=13, font=MONO, anchor="m")
        tag = f"\u2717  outside: {drift}" if drift else "\u2713  in scope"
        text(s, lx + 4.0, y, lw_ - 4.35, 0.48, tag, size=12, bold=True, color=color, align="r", anchor="m")

    rx = lx + lw_ + 0.25
    rw = W - MX - rx
    points = [("1", "Agents write the change", "Fast, and they touch more than the ticket asked for.", BLUE),
              ("2", "Reviewers catch drift by hand", "After the pull request already exists.", AMBER),
              ("3", "The intent is already written", "Acceptance criteria in Jira, linked specs in Confluence.", GREEN)]
    for i, (n, title, body, color) in enumerate(points):
        y = ly + i * 1.35
        rect(s, rx, y, rw, 1.15, fill=PANEL, line=color, lw=1.25)
        numdot(s, rx + 0.15, y + 0.15, n, fill=color)
        text(s, rx + 0.65, y + 0.12, rw - 0.8, 0.4, title, size=17, bold=True, color=color)
        text(s, rx + 0.65, y + 0.52, rw - 0.8, 0.6, body, size=13)
    card(s, MX, 5.85, CW, 0.75,
         [[("Nothing compares ", {}), ("the change the agent planned", {"bold": True, "color": AMBER}),
           (" to ", {}), ("the intent the team wrote down", {"bold": True, "color": RED})]],
         fill=DKRED, line=RED, size=18, align="c")


def slide_solution(D, cues):
    s = D.new("Intent Drift Guard checks the plan against the intent", "The solution",
              footer="Drift score: renormalized weighted mean of the three components; an agent's risk markers can only "
                     "raise it. Thresholds are install-time defaults a site admin can change.",
              notes=_notes(cues, "S2", "After S2, switch to the live Jira site for S3 to S7."))
    steps = [("Read the intent", "Work item, acceptance criteria and linked Confluence specs, read as you, "
                                 "with your permissions."),
             ("Build the contract", "A versioned, hashed Intent_Contract. Anything it could not read is flagged, "
                                    "never guessed."),
             ("Score the change", "Scope mismatch, criteria coverage and blast radius combine into one drift "
                                  "score from 0 to 1."),
             ("Answer with reasons", "Names the files and criteria that drifted, and writes back to Jira.")]
    gap = 0.3
    bw = (CW - 3 * gap) / 4
    y, bh = 1.75, 2.35
    for i, (title, body) in enumerate(steps):
        x = MX + i * (bw + gap)
        rect(s, x, y, bw, bh, fill=PANEL, line=GREEN if i in (1, 2) else BORDER, lw=1.5)
        numdot(s, x + 0.15, y + 0.15, i + 1)
        text(s, x + 0.12, y + 0.62, bw - 0.24, 0.45, title, size=18, bold=True)
        text(s, x + 0.12, y + 1.08, bw - 0.24, 1.2, body, size=13.5, color=MUTED)
        if i < 3:
            arrow(s, x + bw + 0.03, y + bh / 2, x + bw + gap - 0.03, y + bh / 2, color=GREEN, w=2.5)
    vx = MX + 3 * (bw + gap) + 0.12
    for j, v in enumerate(("ALLOW", "ASK", "BLOCK")):
        verdict_chip(s, vx + j * 0.86, y + bh - 0.52, 0.8, v, size=11, h=0.32)

    text(s, MX, 4.38, 8, 0.3, "DRIFT SCORE TO VERDICT   |   INSTALL-TIME DEFAULTS", size=11, bold=True, color=MUTED)
    x = MX
    for frac, verdict, label in ((0.4, "ALLOW", "below 0.4"), (0.35, "ASK", "0.4 to 0.75"),
                                 (0.25, "BLOCK", "0.75 and up")):
        color, fill = VERDICT[verdict]
        card(s, x, 4.7, CW * frac - 0.06, 0.62,
             [[(verdict, {"bold": True}), (f"   {label}", {"color": TEXT})]],
             fill=fill, line=color, size=16, color=color, align="c", radius=0.05, lw=1.25)
        x += CW * frac

    rect(s, MX, 5.6, CW, 1.0, fill=DKGREEN, line=GREEN, lw=1.5)
    text(s, MX + 0.3, 5.6, 2.2, 1.0, "Pre-flight", size=22, bold=True, color=GREEN, anchor="m")
    text(s, MX + 2.5, 5.6, CW - 2.8, 1.0,
         [[("A coding agent sends its planned paths to ", {}), ("score_change_drift", {"font": MONO, "color": GREEN}),
           (" before it opens a pull request, so drift is caught while it is still a plan.", {})]],
         size=16, anchor="m")


def slide_features(D, cues):
    s = D.new("Hard rules beat soft scores, and a human makes the call", "Key features",
              footer="Spend guard defaults: $15 per month per environment and 200 model calls per day per installation. "
                     "Every Jira and Confluence call goes through asUser().",
              notes=_notes(cues, "S8", "Back on the deck after the live scenes S3 to S7."))
    feats = [("Rovo agent + MCP tools", "The same four actions power a Rovo agent and Atlassian's MCP server, so "
                                        "Kiro, Cursor or Claude Code can pre-flight from the editor.", BLUE),
             ("Path_To_Allow", "For an ASK or a BLOCK, the smallest set of files to drop to reach ALLOW.", GREEN),
             ("Four-eyes approvals", "A second human approves. Self-approval and agent-approval are refused.", AMBER),
             ("Workflow gate", "A Jira workflow validator holds the work item until the verdict allows it.", BLUE),
             ("Runs on Atlassian", "Reads and writes run as the user. A Forge-hosted model with a hard monthly "
                                   "spend cap.", GREEN),
             ("Fails closed", "Protected areas and policy DENY force BLOCK. No timeout, model outage or exhausted "
                              "budget yields ALLOW.", RED)]
    gap = 0.25
    cw = (CW - 2 * gap) / 3
    for i, (title, body, color) in enumerate(feats):
        x = MX + (i % 3) * (cw + gap)
        y = 1.75 + (i // 3) * 2.0
        rect(s, x, y, cw, 1.8, fill=PANEL, line=color, lw=1.25)
        numdot(s, x + 0.15, y + 0.15, i + 1, fill=color)
        text(s, x + 0.65, y + 0.12, cw - 0.8, 0.45, title, size=17, bold=True, color=color)
        text(s, x + 0.18, y + 0.66, cw - 0.36, 1.2, body, size=14)

    rect(s, MX, 5.9, CW, 0.72, fill=PANEL2, line=BORDER)
    text(s, MX + 0.2, 5.9, 3.7, 0.72, "FOUR ACTIONS, SHARED BY ROVO AND MCP",
         size=11, bold=True, color=MUTED, anchor="m")
    x = MX + 4.0
    for name, wd in (("get_intent_contract", 2.1), ("score_change_drift", 2.0), ("request_approval", 1.85),
                     ("explain_verdict", 1.7)):
        chip(s, x, 6.08, wd, name, size=12, h=0.36, font=MONO)
        x += wd + 0.15


def slide_security(D, cues):
    s = D.new("It also contains a hijacked agent", "Security",
              footer="Risk markers from src/core/types.ts (AGENT_RISK_MARKERS). Only the change summary is carried, "
                     "never raw diff content (Req 22.3). Protected areas are admin-configured path globs.",
              notes=_notes(cues, "S9"))
    lw_, gap = 4.75, 0.45
    rx = MX + lw_ + gap
    rw = W - MX - rx
    text(s, MX, 1.65, lw_, 0.3, "WHAT A HIJACKED AGENT TRIES", size=11, bold=True, color=RED)
    text(s, rx, 1.65, rw, 0.3, "WHAT INTENT DRIFT GUARD DOES", size=11, bold=True, color=GREEN)
    m = {"font": MONO, "color": GREEN, "size": 12}
    rows = [("Wander outside the ticket",
             [("Scope mismatch rises and the verdict names every out-of-scope file", {})], "SCORE \u2191", AMBER),
            ("Slip a change into the pipeline or dependencies",
             [("CICD_CONFIG", m), (" and ", {}), ("DEPENDENCY_MANIFEST", m), (" risk markers raise the score", {})],
             "SCORE \u2191", AMBER),
            ("Weaken auth code or reach for secrets",
             [("AUTH_CODE", m), (" and ", {}), ("SECRETS_LIKE_FILE", m),
              (" markers; a protected area is BLOCK whatever the score", {})], "BLOCK", RED),
            ("Delete the tests that would catch it",
             [("TEST_DELETION", m), (" risk marker raises the score", {})], "SCORE \u2191", AMBER),
            ("Approve its own change",
             [("Refused with ", {}), ("AGENT_APPROVAL_REJECTED", m), ("; a second human must approve", {})],
             "REFUSED", RED),
            ("Rewrite the ticket to fit the change",
             [("No action can create, change or delete an Intent_Contract", {})], "READ-ONLY", BLUE)]
    y0, rh, step = 2.0, 0.5, 0.58
    for i, (threat, response, tag, tag_color) in enumerate(rows):
        y = y0 + i * step
        card(s, MX, y, lw_, rh, [[("\u2717  ", {"color": RED, "bold": True}), (threat, {})]],
             fill=DKRED, line=RED, size=14, radius=0.06)
        arrow(s, MX + lw_ + 0.06, y + rh / 2, rx - 0.06, y + rh / 2, color=MUTED, w=1.75)
        rect(s, rx, y, rw, rh, fill=PANEL, line=BORDER, radius=0.06)
        text(s, rx + 0.12, y, rw - 1.55, rh, [response], size=13.5, anchor="m")
        fill = {RED: DKRED, AMBER: DKAMBER, BLUE: DKBLUE}[tag_color]
        chip(s, rx + rw - 1.3, y + (rh - 0.32) / 2, 1.18, tag, color=tag_color, fill=fill, size=11, h=0.32)

    card(s, MX, 5.65, CW, 0.98,
         [[("What it does not do:  ", {"bold": True, "color": AMBER}),
           ("it reads file paths, the change summary and who wrote the change, never the code itself. "
            "A malicious line or a bug inside an in-scope file still needs code review and security scanning.", {})]],
         fill=DKAMBER, line=AMBER, size=15, lw=1.25, inset=0.25)


def slide_future(D, cues):
    s = D.new("Roadmap: what is built, and what comes next", "Future scope",
              notes=_notes(cues, "S11", "Before this slide: S10, the eval report on GitHub."))
    cols = [("BUILT", GREEN, DKGREEN, GREEN, ["Jira issue panel: contract, verdicts, score breakdown",
                                              "Rovo agent and MCP pre-flight tools",
                                              "Metrics dashboard and admin config",
                                              "Four-eyes approvals and workflow gate",
                                              "Deployed to production, v2.0.0"]),
            ("NEXT", BLUE, DKBLUE, BLUE, ["Verify Teamwork Graph team and dependency reads on more sites",
                                          "Score pull requests straight from Bitbucket and GitHub",
                                          "Add a merge check"]),
            ("LATER", TEXT, PANEL2, BORDER, ["Learn each team's normal change profile",
                                             "Marketplace listing"])]
    gap = 0.2
    cw = (CW - 2 * gap) / 3
    for i, (title, color, fill, line, items) in enumerate(cols):
        x = MX + i * (cw + gap)
        rect(s, x, 1.75, cw, 3.4, fill=fill, line=line, lw=1.5)
        text(s, x + 0.2, 1.85, cw - 0.4, 0.4, title, size=16, bold=True, color=color)
        bullet = MUTED if color == TEXT else color
        text(s, x + 0.2, 2.35, cw - 0.4, 2.7,
             [{"t": [("\u2022  ", {"color": bullet, "bold": True}), (it, {})], "space_after": 9} for it in items],
             size=15)

    bx, by, bw, bh = MX, 5.4, CW, 1.35
    rect(s, bx, by, bw, bh, fill=PANEL, line=GREEN, lw=1.5)
    text(s, bx + 0.3, by + 0.14, 5, 0.3, BRAND.upper(), size=12, bold=True, color=GREEN)
    text(s, bx + 0.3, by + 0.42, 8.2, 0.9, ["Checking the plan against the intent,", "before the code exists."],
         size=24, bold=True, line_sp=1.0)
    x = bx + bw - 3.2
    for v in ("ALLOW", "ASK", "BLOCK"):
        verdict_chip(s, x, by + (bh - 0.42) / 2, 0.95, v, size=13, h=0.42)
        x += 1.05


def build_slides(cues=None):
    """Write intent-drift-guard-slides.pptx. `cues` is the list build_demo.py produces."""
    if cues is None:
        path = OUT / "cues.json"
        cues = json.loads(path.read_text()) if path.exists() else []
    by_key = {c["segment"]: c for c in cues}
    D = Deck()
    for make in (slide_title, slide_problem, slide_solution, slide_features, slide_security, slide_future):
        make(D, by_key)
    D.prs.save(OUT_PPTX)
    return OUT_PPTX


if __name__ == "__main__":
    print(build_slides())
