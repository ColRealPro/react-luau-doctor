import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-unparented-instance", {
  valid: [
    {
      name: "instances that are parented, handed off or kept where other code can parent them",
      code: dedent`
        local Lighting = game:GetService("Lighting")
        local function Effects(props)
          local blurRef = React.useRef(nil)
          local frameRef = React.useRef(nil)
          local glow, setGlow = React.useState(nil)
          React.useEffect(function()
            local corner = Instance.new("UICorner", props.frame)
            corner.CornerRadius = UDim.new(0, 4)
            local blur = Instance.new("BlurEffect")
            blur.Size = 8
            blurRef.current = blur
            local light = Instance.new("PointLight")
            light.Range = 4
            setGlow(light)
            local stroke = Instance.new("UIStroke")
            stroke.Thickness = 2
            props.attach(stroke)
            local gradient = Instance.new("UIGradient")
            gradient.Rotation = 90
            local target = gradient
            target.Parent = props.frame
            local frame = Instance.new("Frame")
            frame.Size = UDim2.fromScale(1, 1)
            frameRef.current = frame
          end, {})
          React.useEffect(function()
            blurRef.current.Parent = Lighting
          end, { props.enabled })
          return React.createElement("Frame", { ref = frameRef })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "an instance configured or tweened through a ref but never parented",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local function Effect(props)
          local effectRef = React.useRef(nil)
          React.useEffect(function()
            local effect = Instance.new("ColorCorrectionEffect")
            effect.Name = "Correction"
            effectRef.current = effect
            return function() effect:Destroy() end
          end, {})
          React.useEffect(function()
            if props.enabled and effectRef.current then
              TweenService:Create(effectRef.current, TweenInfo.new(1), { Saturation = -1 }):Play()
            end
          end, { props.enabled, effectRef })
          return nil
        end
      `,
      errors: [{ line: 5, column: 20, message: "Effect sets up a new ColorCorrectionEffect but never parents it, so it has no effect" }],
    },
  ],
});
